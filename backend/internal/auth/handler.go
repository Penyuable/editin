package auth

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"klipr/backend/internal/db/dbq"
	"klipr/backend/internal/httpx"
)

// Handler exposes auth endpoints.
type Handler struct{ svc *Service }

// NewHandler creates the auth HTTP handler.
func NewHandler(svc *Service) *Handler { return &Handler{svc: svc} }

// MeResponse is the /v1/me payload.
type MeResponse struct {
	ID           string  `json:"id"`
	Email        *string `json:"email"`
	Name         string  `json:"name"`
	AuthProvider string  `json:"authProvider"`
	Pro          bool    `json:"pro"`
}

type tokenPair struct {
	AccessToken           string     `json:"accessToken"`
	AccessTokenExpiresAt  time.Time  `json:"accessTokenExpiresAt"`
	RefreshToken          string     `json:"refreshToken"`
	RefreshTokenExpiresAt time.Time  `json:"refreshTokenExpiresAt"`
	User                  MeResponse `json:"user"`
}

func (h *Handler) writeSession(w http.ResponseWriter, r *http.Request, status int, s Session) {
	_, pro, err := h.svc.User(r.Context(), s.User.ID)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.JSON(w, status, tokenPair{
		AccessToken: s.AccessToken, AccessTokenExpiresAt: s.AccessExpiresAt,
		RefreshToken: s.RefreshToken, RefreshTokenExpiresAt: s.RefreshExpiresAt,
		User: meFrom(s.User, pro),
	})
}

func meFrom(u dbq.User, pro bool) MeResponse {
	return MeResponse{ID: u.ID.String(), Email: u.Email, Name: u.Name, AuthProvider: u.AuthProvider, Pro: pro}
}

func (h *Handler) fail(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, ErrInvalidInput):
		httpx.Error(w, http.StatusBadRequest, "invalid_input", err.Error())
	case errors.Is(err, ErrEmailTaken):
		httpx.Error(w, http.StatusConflict, "email_taken", err.Error())
	case errors.Is(err, ErrAccountExists):
		httpx.Error(w, http.StatusConflict, "account_exists", err.Error())
	case errors.Is(err, ErrBadCredentials):
		httpx.Error(w, http.StatusUnauthorized, "bad_credentials", err.Error())
	case errors.Is(err, ErrInvalidRefresh):
		httpx.Error(w, http.StatusUnauthorized, "invalid_refresh_token", err.Error())
	case errors.Is(err, ErrIDToken):
		httpx.Error(w, http.StatusUnauthorized, "invalid_id_token", "ID token could not be verified")
	default:
		httpx.Internal(w, r, err)
	}
}

// Register handles POST /v1/auth/register.
func (h *Handler) Register(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Email, Password, Name, DeviceID string
	}
	if !httpx.Decode(w, r, &req) {
		return
	}
	s, err := h.svc.Register(r.Context(), req.Email, req.Password, req.Name, req.DeviceID)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	h.writeSession(w, r, http.StatusCreated, s)
}

// Login handles POST /v1/auth/login.
func (h *Handler) Login(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Email, Password, DeviceID string
	}
	if !httpx.Decode(w, r, &req) {
		return
	}
	s, err := h.svc.Login(r.Context(), req.Email, req.Password, req.DeviceID)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	h.writeSession(w, r, http.StatusOK, s)
}

// OAuth returns a handler for POST /v1/auth/oauth/{provider}.
func (h *Handler) OAuth(provider string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			IDToken, Nonce, Name, DeviceID string
		}
		if !httpx.Decode(w, r, &req) {
			return
		}
		if req.IDToken == "" {
			httpx.Error(w, http.StatusBadRequest, "invalid_input", "idToken is required")
			return
		}
		s, err := h.svc.OAuth(r.Context(), provider, req.IDToken, req.Nonce, req.Name, req.DeviceID)
		if err != nil {
			h.fail(w, r, err)
			return
		}
		h.writeSession(w, r, http.StatusOK, s)
	}
}

// Refresh handles POST /v1/auth/refresh.
func (h *Handler) Refresh(w http.ResponseWriter, r *http.Request) {
	var req struct{ RefreshToken string }
	if !httpx.Decode(w, r, &req) {
		return
	}
	s, err := h.svc.Refresh(r.Context(), req.RefreshToken)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	h.writeSession(w, r, http.StatusOK, s)
}

// Logout handles POST /v1/auth/logout.
func (h *Handler) Logout(w http.ResponseWriter, r *http.Request) {
	var req struct{ RefreshToken string }
	if !httpx.Decode(w, r, &req) {
		return
	}
	if err := h.svc.Logout(r.Context(), req.RefreshToken); err != nil {
		httpx.Internal(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// Me handles GET /v1/me.
func (h *Handler) Me(w http.ResponseWriter, r *http.Request) {
	uid, _ := httpx.UserID(r.Context())
	u, pro, err := h.svc.User(r.Context(), uid)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpx.Error(w, http.StatusUnauthorized, "unauthorized", "user no longer exists")
			return
		}
		httpx.Internal(w, r, err)
		return
	}
	httpx.JSON(w, http.StatusOK, meFrom(u, pro))
}

// RequireAuth rejects requests without a valid Bearer access token.
func RequireAuth(tokens *Tokens) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			raw, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
			if !ok || raw == "" {
				httpx.Error(w, http.StatusUnauthorized, "unauthorized", "missing bearer token")
				return
			}
			uid, err := tokens.Parse(raw)
			if err != nil {
				httpx.Error(w, http.StatusUnauthorized, "unauthorized", "invalid or expired token")
				return
			}
			next.ServeHTTP(w, r.WithContext(httpx.WithUserID(r.Context(), uid)))
		})
	}
}
