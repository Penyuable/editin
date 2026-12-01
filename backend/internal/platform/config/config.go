// Package config loads runtime configuration from environment variables.
// Secrets are only ever read from the environment (WARN-03); see backend/.env.example.
package config

import (
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

// Config is the full runtime configuration of the API.
type Config struct {
	Env      string // dev | staging | production
	HTTPAddr string

	DatabaseURL string
	RedisURL    string // optional; in-memory rate limiting is used when empty

	JWTSecret       []byte
	JWTIssuer       string
	AccessTTL       time.Duration
	RefreshTTL      time.Duration
	GoogleClientIDs []string // accepted "aud" values for Google ID tokens
	AppleClientIDs  []string // accepted "aud" values for Apple ID tokens (bundle id / service id)

	S3Endpoint  string
	S3Region    string
	S3Bucket    string
	S3AccessKey string
	S3SecretKey string
	S3UseSSL    bool
	PresignTTL  time.Duration

	SentryDSN string
	Release   string

	AuthRateLimitPerMinute int

	// Billing
	AppleBundleID              string
	AppleEnvironment           string // Production | Sandbox
	GooglePackageName          string
	GoogleServiceAccountJSON   string // JSON key content (from secret manager), may be empty in dev
	GooglePubSubAudience       string // expected "aud" of Pub/Sub push OIDC tokens
	GooglePubSubServiceAccount string // expected "email" claim of Pub/Sub push tokens
}

// Load reads configuration from the environment and validates it.
func Load() (Config, error) {
	c := Config{
		Env:                        env("APP_ENV", "dev"),
		HTTPAddr:                   env("HTTP_ADDR", ":8080"),
		DatabaseURL:                os.Getenv("DATABASE_URL"),
		RedisURL:                   os.Getenv("REDIS_URL"),
		JWTSecret:                  []byte(os.Getenv("JWT_SECRET")),
		JWTIssuer:                  env("JWT_ISSUER", "klipr-api"),
		AccessTTL:                  envDuration("ACCESS_TOKEN_TTL", 15*time.Minute),
		RefreshTTL:                 envDuration("REFRESH_TOKEN_TTL", 30*24*time.Hour),
		GoogleClientIDs:            envList("GOOGLE_CLIENT_IDS"),
		AppleClientIDs:             envList("APPLE_CLIENT_IDS"),
		S3Endpoint:                 os.Getenv("S3_ENDPOINT"),
		S3Region:                   env("S3_REGION", "auto"),
		S3Bucket:                   os.Getenv("S3_BUCKET"),
		S3AccessKey:                os.Getenv("S3_ACCESS_KEY_ID"),
		S3SecretKey:                os.Getenv("S3_SECRET_ACCESS_KEY"),
		S3UseSSL:                   envBool("S3_USE_SSL", true),
		PresignTTL:                 envDuration("PRESIGN_TTL", 15*time.Minute),
		SentryDSN:                  os.Getenv("SENTRY_DSN"),
		Release:                    env("RELEASE", "dev"),
		AuthRateLimitPerMinute:     envInt("AUTH_RATE_LIMIT_PER_MINUTE", 10),
		AppleBundleID:              os.Getenv("APPLE_BUNDLE_ID"),
		AppleEnvironment:           env("APPLE_ENVIRONMENT", "Sandbox"),
		GooglePackageName:          os.Getenv("GOOGLE_PACKAGE_NAME"),
		GoogleServiceAccountJSON:   os.Getenv("GOOGLE_SERVICE_ACCOUNT_JSON"),
		GooglePubSubAudience:       os.Getenv("GOOGLE_PUBSUB_AUDIENCE"),
		GooglePubSubServiceAccount: os.Getenv("GOOGLE_PUBSUB_SERVICE_ACCOUNT"),
	}
	return c, c.Validate()
}

// Validate checks required settings.
func (c Config) Validate() error {
	var errs []error
	switch c.Env {
	case "dev", "staging", "production":
	default:
		errs = append(errs, fmt.Errorf("APP_ENV must be dev, staging or production, got %q", c.Env))
	}
	if c.DatabaseURL == "" {
		errs = append(errs, errors.New("DATABASE_URL is required"))
	}
	if len(c.JWTSecret) < 32 {
		errs = append(errs, errors.New("JWT_SECRET must be at least 32 bytes"))
	}
	if c.Env != "dev" && c.SentryDSN == "" {
		errs = append(errs, errors.New("SENTRY_DSN is required outside dev"))
	}
	if c.AccessTTL <= 0 || c.RefreshTTL <= c.AccessTTL {
		errs = append(errs, errors.New("token TTLs are invalid"))
	}
	return errors.Join(errs...)
}

func env(key, def string) string {
	if v, ok := os.LookupEnv(key); ok && v != "" {
		return v
	}
	return def
}

func envList(key string) []string {
	var out []string
	for _, p := range strings.Split(os.Getenv(key), ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

func envDuration(key string, def time.Duration) time.Duration {
	if d, err := time.ParseDuration(os.Getenv(key)); err == nil {
		return d
	}
	return def
}

func envInt(key string, def int) int {
	if n, err := strconv.Atoi(os.Getenv(key)); err == nil {
		return n
	}
	return def
}

func envBool(key string, def bool) bool {
	if b, err := strconv.ParseBool(os.Getenv(key)); err == nil {
		return b
	}
	return def
}
