// Command api runs the Klipr HTTP API.
package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/getsentry/sentry-go"
	sentryhttp "github.com/getsentry/sentry-go/http"
	"github.com/redis/go-redis/v9"

	"klipr/backend/internal/asset"
	"klipr/backend/internal/auth"
	"klipr/backend/internal/billing"
	"klipr/backend/internal/db/dbq"
	httpapi "klipr/backend/internal/http"
	"klipr/backend/internal/platform/config"
	"klipr/backend/internal/platform/database"
	"klipr/backend/internal/platform/ratelimit"
	"klipr/backend/internal/platform/storage"
	"klipr/backend/internal/project"
)

func main() {
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stdout, nil)))
	if err := run(); err != nil {
		slog.Error("fatal", "err", err)
		os.Exit(1)
	}
}

func run() error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if cfg.SentryDSN != "" {
		if err := sentry.Init(sentry.ClientOptions{
			Dsn: cfg.SentryDSN, Environment: cfg.Env, Release: cfg.Release,
			TracesSampleRate: 0.1, // default data collection: no PII
		}); err != nil {
			return err
		}
		defer sentry.Flush(2 * time.Second)
	}

	pool, err := database.Open(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer pool.Close()
	if err := database.Migrate(ctx, pool); err != nil {
		return err
	}

	var store storage.Store
	if cfg.S3Endpoint != "" {
		s3, err := storage.NewS3(cfg.S3Endpoint, cfg.S3Region, cfg.S3Bucket, cfg.S3AccessKey, cfg.S3SecretKey, cfg.S3UseSSL)
		if err != nil {
			return err
		}
		store = s3
	} else {
		if cfg.Env != "dev" {
			return errors.New("S3_ENDPOINT is required outside dev")
		}
		slog.Warn("S3 not configured: using in-memory store (dev only)")
		store = storage.NewMemory("http://localhost:9000/dev-bucket")
	}

	var limiter ratelimit.Limiter = ratelimit.NewMemory(cfg.AuthRateLimitPerMinute, time.Minute)
	if cfg.RedisURL != "" {
		opt, err := redis.ParseURL(cfg.RedisURL)
		if err != nil {
			return err
		}
		rdb := redis.NewClient(opt)
		defer func() { _ = rdb.Close() }()
		limiter = ratelimit.NewRedis(rdb, "rl:", cfg.AuthRateLimitPerMinute, time.Minute)
	}

	tokens := auth.NewTokens(cfg.JWTSecret, cfg.JWTIssuer, cfg.AccessTTL)
	authSvc := auth.NewService(pool, tokens, cfg.RefreshTTL,
		auth.NewGoogleVerifier(cfg.GoogleClientIDs), auth.NewAppleVerifier(cfg.AppleClientIDs))

	appleJWS, err := billing.NewAppleJWSVerifier()
	if err != nil {
		return err
	}
	var play billing.GooglePlay
	if cfg.GoogleServiceAccountJSON != "" && cfg.GooglePackageName != "" {
		p, err := billing.NewGooglePlayAPI(ctx, cfg.GooglePackageName, []byte(cfg.GoogleServiceAccountJSON))
		if err != nil {
			return err
		}
		play = p
	}
	var pubsub auth.IDTokenVerifier
	if cfg.GooglePubSubAudience != "" {
		pubsub = auth.NewGoogleVerifier([]string{cfg.GooglePubSubAudience})
	}
	billingSvc := billing.NewService(pool, billing.Config{
		AppleBundleID: cfg.AppleBundleID, AppleEnvironment: cfg.AppleEnvironment,
		GooglePackageName: cfg.GooglePackageName, PubSubServiceAccount: cfg.GooglePubSubServiceAccount,
	}, appleJWS, play, pubsub)

	deps := httpapi.Deps{
		Auth:           authSvc,
		Projects:       project.NewHandler(pool),
		Assets:         asset.NewHandler(pool, store, cfg.PresignTTL),
		Billing:        billing.NewHandler(billingSvc),
		Queries:        dbq.New(pool),
		Store:          store,
		AuthLimiter:    limiter,
		ClientIPHeader: os.Getenv("CLIENT_IP_HEADER"),
	}
	if cfg.SentryDSN != "" {
		deps.Wrap = sentryhttp.New(sentryhttp.Options{Repanic: true}).Handle
	}

	srv := &http.Server{
		Addr:              cfg.HTTPAddr,
		Handler:           httpapi.NewRouter(deps),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       60 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
	errCh := make(chan error, 1)
	go func() {
		slog.Info("listening", "addr", cfg.HTTPAddr, "env", cfg.Env)
		errCh <- srv.ListenAndServe()
	}()
	select {
	case err := <-errCh:
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
	case <-ctx.Done():
	}
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	return srv.Shutdown(shutdownCtx)
}
