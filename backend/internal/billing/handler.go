package billing

import (
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"

	"klipr/backend/internal/httpx"
)

// Handler serves billing endpoints.
type Handler struct{ svc *Service }

// NewHandler creates the billing handler.
func NewHandler(svc *Service) *Handler { return &Handler{svc: svc} }

// Verify handles POST /v1/billing/verify.
func (h *Handler) Verify(w http.ResponseWriter, r *http.Request) {
	uid, _ := httpx.UserID(r.Context())
	var req struct {
		Platform          string `json:"platform"`
		ProductID         string `json:"productId"`
		PurchaseToken     string `json:"purchaseToken"`
		SignedTransaction string `json:"signedTransaction"`
	}
	if !httpx.Decode(w, r, &req) {
		return
	}
	var (
		ent Entitlement
		err error
	)
	switch {
	case req.Platform == "apple" && req.SignedTransaction != "":
		ent, err = h.svc.VerifyApple(r.Context(), uid, req.ProductID, req.SignedTransaction)
	case req.Platform == "google" && req.PurchaseToken != "":
		ent, err = h.svc.VerifyGoogle(r.Context(), uid, req.ProductID, req.PurchaseToken)
	default:
		httpx.Error(w, http.StatusBadRequest, "invalid_input", "apple requires signedTransaction, google requires purchaseToken")
		return
	}
	switch {
	case err == nil:
		httpx.JSON(w, http.StatusOK, ent)
	case errors.Is(err, ErrInvalidSignature), errors.Is(err, ErrStoreRejected), errors.Is(err, ErrMismatch):
		httpx.Error(w, http.StatusPaymentRequired, "purchase_invalid", "purchase could not be verified")
	case errors.Is(err, ErrOwnedByOther):
		httpx.Error(w, http.StatusConflict, "purchase_owned_by_other", err.Error())
	case errors.Is(err, ErrNotConfigured):
		httpx.Error(w, http.StatusServiceUnavailable, "billing_unavailable", "billing provider not configured")
	default:
		httpx.Internal(w, r, err)
	}
}

// AppleWebhook handles POST /v1/webhooks/apple.
func (h *Handler) AppleWebhook(w http.ResponseWriter, r *http.Request) {
	var req struct {
		SignedPayload string `json:"signedPayload"`
	}
	if !httpx.Decode(w, r, &req) {
		return
	}
	err := h.svc.HandleAppleNotification(r.Context(), req.SignedPayload)
	switch {
	case err == nil:
		w.WriteHeader(http.StatusNoContent)
	case errors.Is(err, ErrInvalidSignature), errors.Is(err, ErrMismatch):
		// 4xx: Apple will not retry an invalid payload forever.
		httpx.Error(w, http.StatusBadRequest, "invalid_notification", "notification rejected")
	default:
		// 5xx makes Apple retry later.
		httpx.Internal(w, r, err)
	}
}

// GoogleWebhook handles POST /v1/webhooks/google (Pub/Sub push).
func (h *Handler) GoogleWebhook(w http.ResponseWriter, r *http.Request) {
	bearer, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		httpx.Error(w, http.StatusBadRequest, "invalid_input", "cannot read body")
		return
	}
	err = h.svc.HandleGoogleNotification(r.Context(), bearer, body)
	switch {
	case err == nil:
		w.WriteHeader(http.StatusNoContent)
	case errors.Is(err, ErrUnauthorized):
		httpx.Error(w, http.StatusUnauthorized, "unauthorized", "push not authenticated")
	case errors.Is(err, ErrMismatch):
		// Ack malformed/foreign messages so Pub/Sub does not redeliver them forever.
		slog.WarnContext(r.Context(), "google notification ignored", "reason", err.Error())
		w.WriteHeader(http.StatusNoContent)
	default:
		httpx.Internal(w, r, err)
	}
}
