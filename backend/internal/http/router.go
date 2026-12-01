// Package httpapi wires handlers, middleware and routes.
package httpapi

import (
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"
	"github.com/google/uuid"

	"klipr/backend/internal/asset"
	"klipr/backend/internal/auth"
	"klipr/backend/internal/billing"
	"klipr/backend/internal/db/dbq"
	"klipr/backend/internal/httpx"
	"klipr/backend/internal/platform/ratelimit"
	"klipr/backend/internal/platform/storage"
	"klipr/backend/internal/project"
)

// Deps are the router dependencies.
type Deps struct {
	Auth           *auth.Service
	Projects       *project.Handler
	Assets         *asset.Handler
	Billing        *billing.Handler
	Queries        *dbq.Queries
	Store          storage.Store
	AuthLimiter    ratelimit.Limiter
	ClientIPHeader string // e.g. "Fly-Client-IP" / "CF-Connecting-IP" when behind a trusted proxy
	// Wrap optionally wraps the whole handler (Sentry).
	Wrap func(http.Handler) http.Handler
}

// NewRouter builds the HTTP handler.
func NewRouter(d Deps) http.Handler {
	r := chi.NewRouter()
	r.Use(middleware.RequestID)
	r.Use(accessLog)
	r.Use(middleware.Recoverer)
	r.Use(middleware.Timeout(30 * time.Second))

	r.Get("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		httpx.JSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})

	authH := auth.NewHandler(d.Auth)
	r.Route("/v1", func(r chi.Router) {
		r.Group(func(r chi.Router) {
			r.Use(rateLimit(d.AuthLimiter, d.ClientIPHeader))
			r.Post("/auth/register", authH.Register)
			r.Post("/auth/login", authH.Login)
			r.Post("/auth/oauth/google", authH.OAuth("google"))
			r.Post("/auth/oauth/apple", authH.OAuth("apple"))
			r.Post("/auth/refresh", authH.Refresh)
			r.Post("/auth/logout", authH.Logout)
		})

		if d.Billing != nil {
			r.Post("/webhooks/google", d.Billing.GoogleWebhook)
			r.Post("/webhooks/apple", d.Billing.AppleWebhook)
		}

		r.Group(func(r chi.Router) {
			r.Use(auth.RequireAuth(d.Auth.Tokens()))
			r.Get("/me", authH.Me)
			r.Delete("/me", deleteAccount(d))

			r.Get("/projects", d.Projects.List)
			r.Get("/projects/{id}", d.Projects.Get)
			r.Put("/projects/{id}", d.Projects.Put)
			r.Delete("/projects/{id}", d.Projects.Delete)

			r.Get("/assets", d.Assets.List)
			r.Post("/assets/upload-url", d.Assets.CreateUploadURL)
			r.Get("/assets/{id}/download-url", d.Assets.DownloadURL(func(r *http.Request, uid uuid.UUID) (bool, error) {
				return d.Queries.HasActiveEntitlement(r.Context(), uid)
			}))
			r.Post("/media/upload-url", d.Assets.MediaUploadURL)
			r.Post("/media/complete", d.Assets.MediaComplete)

			if d.Billing != nil {
				r.Post("/billing/verify", d.Billing.Verify)
			}
		})
	})

	var h http.Handler = r
	if d.Wrap != nil {
		h = d.Wrap(h)
	}
	return h
}

// deleteAccount handles DELETE /v1/me: removes the user (DB cascades to all their rows) and their
// storage objects. Requires {"confirm":"DELETE"} to avoid accidental calls.
func deleteAccount(d Deps) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		uid, _ := httpx.UserID(r.Context())
		var req struct {
			Confirm string `json:"confirm"`
		}
		if !httpx.Decode(w, r, &req) {
			return
		}
		if req.Confirm != "DELETE" {
			httpx.Error(w, http.StatusBadRequest, "confirmation_required", `send {"confirm":"DELETE"}`)
			return
		}
		// Storage first: if it fails the account still exists and the user can retry.
		if d.Store != nil {
			if err := d.Store.DeletePrefix(r.Context(), "users/"+uid.String()+"/"); err != nil {
				httpx.Internal(w, r, err)
				return
			}
		}
		if _, err := d.Queries.DeleteUser(r.Context(), uid); err != nil {
			httpx.Internal(w, r, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}
}

// accessLog logs method, route pattern, status and latency only — never query strings,
// bodies, emails or tokens (WARN-16).
func accessLog(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		ww := middleware.NewWrapResponseWriter(w, r.ProtoMajor)
		next.ServeHTTP(ww, r)
		route := chi.RouteContext(r.Context()).RoutePattern()
		slog.InfoContext(r.Context(), "http",
			"method", r.Method, "route", route, "status", ww.Status(),
			"dur_ms", time.Since(start).Milliseconds(), "req_id", middleware.GetReqID(r.Context()))
	})
}

func clientIP(r *http.Request, header string) string {
	if header != "" {
		if v := r.Header.Get(header); v != "" {
			return v
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func rateLimit(l ratelimit.Limiter, ipHeader string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ok, retry, err := l.Allow(r.Context(), "auth:"+clientIP(r, ipHeader))
			if err != nil {
				// Fail open on limiter backend errors, but record them.
				slog.ErrorContext(r.Context(), "rate limiter error", "err", err)
			} else if !ok {
				w.Header().Set("Retry-After", strconv.Itoa(int(retry.Seconds()+0.999)))
				httpx.Error(w, http.StatusTooManyRequests, "rate_limited", "too many requests")
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}
