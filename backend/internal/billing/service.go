// Package billing verifies in-app purchases with Google Play and the App Store and stores the
// resulting entitlement server-side. The client's own claims about Pro are never trusted (WARN-04).
package billing

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"klipr/backend/internal/auth"
	"klipr/backend/internal/db/dbq"
)

// Errors mapped to HTTP status codes.
var (
	ErrMismatch      = errors.New("purchase does not match this app, product or account")
	ErrOwnedByOther  = errors.New("purchase is linked to another account")
	ErrNotConfigured = errors.New("billing provider not configured")
	ErrUnauthorized  = errors.New("webhook not authenticated")
)

// Config holds store identifiers.
type Config struct {
	AppleBundleID        string
	AppleEnvironment     string // "Production" or "Sandbox"
	GooglePackageName    string
	PubSubServiceAccount string
}

// Service verifies purchases and processes store notifications.
type Service struct {
	q      *dbq.Queries
	cfg    Config
	apple  *AppleJWSVerifier
	google GooglePlay           // nil when not configured
	pubsub auth.IDTokenVerifier // verifies Pub/Sub push OIDC tokens; nil when not configured
	now    func() time.Time
}

// NewService creates the billing service.
func NewService(pool *pgxpool.Pool, cfg Config, apple *AppleJWSVerifier, google GooglePlay, pubsub auth.IDTokenVerifier) *Service {
	return &Service{q: dbq.New(pool), cfg: cfg, apple: apple, google: google, pubsub: pubsub, now: time.Now}
}

// Entitlement is the verified purchase state.
type Entitlement struct {
	Pro       bool       `json:"pro"`
	Platform  string     `json:"platform"`
	ProductID string     `json:"productId"`
	Status    string     `json:"status"`
	ExpiresAt *time.Time `json:"expiresAt"`
}

func (s *Service) entitlement(ctx context.Context, sub dbq.Subscription) (Entitlement, error) {
	pro, err := s.q.HasActiveEntitlement(ctx, sub.UserID)
	if err != nil {
		return Entitlement{}, err
	}
	return Entitlement{Pro: pro, Platform: sub.Platform, ProductID: sub.ProductID, Status: sub.Status, ExpiresAt: sub.ExpiresAt}, nil
}

// VerifyApple verifies a StoreKit 2 signed transaction for user uid.
func (s *Service) VerifyApple(ctx context.Context, uid uuid.UUID, productID, signedTx string) (Entitlement, error) {
	if s.apple == nil || s.cfg.AppleBundleID == "" {
		return Entitlement{}, ErrNotConfigured
	}
	tx, err := s.appleTransaction(signedTx)
	if err != nil {
		return Entitlement{}, err
	}
	if tx.ProductID != productID {
		return Entitlement{}, ErrMismatch
	}
	if tx.AppAccountToken != "" && !strings.EqualFold(tx.AppAccountToken, uid.String()) {
		return Entitlement{}, ErrMismatch
	}
	status, exp := appleStatus(tx, "", s.now())
	sub, err := s.q.UpsertSubscription(ctx, dbq.UpsertSubscriptionParams{
		UserID: uid, Platform: "apple", ProductID: tx.ProductID, Status: status, ExpiresAt: exp,
		OriginalTransactionID: tx.OriginalTransactionID,
	})
	if err != nil {
		return Entitlement{}, err
	}
	if sub.UserID != uid {
		return Entitlement{}, ErrOwnedByOther
	}
	return s.entitlement(ctx, sub)
}

func (s *Service) appleTransaction(signed string) (AppleTransaction, error) {
	payload, err := s.apple.Verify(signed)
	if err != nil {
		return AppleTransaction{}, err
	}
	var tx AppleTransaction
	if err := json.Unmarshal(payload, &tx); err != nil {
		return AppleTransaction{}, fmt.Errorf("%w: transaction payload", ErrInvalidSignature)
	}
	if tx.BundleID != s.cfg.AppleBundleID || tx.OriginalTransactionID == "" {
		return AppleTransaction{}, ErrMismatch
	}
	if s.cfg.AppleEnvironment == "Production" && tx.Environment != "Production" {
		return AppleTransaction{}, ErrMismatch
	}
	return tx, nil
}

// VerifyGoogle verifies a Google Play subscription purchase token for user uid.
func (s *Service) VerifyGoogle(ctx context.Context, uid uuid.UUID, productID, token string) (Entitlement, error) {
	if s.google == nil {
		return Entitlement{}, ErrNotConfigured
	}
	gs, err := s.google.GetSubscription(ctx, token)
	if err != nil {
		return Entitlement{}, err
	}
	status, gotProduct, exp := googleStatus(gs)
	if gotProduct != productID {
		return Entitlement{}, ErrMismatch
	}
	if ext := gs.ExternalAccountIdentifiers.ObfuscatedExternalAccountID; ext != "" && !strings.EqualFold(ext, uid.String()) {
		return Entitlement{}, ErrMismatch
	}
	sub, err := s.q.UpsertSubscription(ctx, dbq.UpsertSubscriptionParams{
		UserID: uid, Platform: "google", ProductID: gotProduct, Status: status, ExpiresAt: exp, OriginalTransactionID: token,
	})
	if err != nil {
		return Entitlement{}, err
	}
	if sub.UserID != uid {
		return Entitlement{}, ErrOwnedByOther
	}
	if gs.LinkedPurchaseToken != "" {
		s.supersede(ctx, gs.LinkedPurchaseToken)
	}
	if gs.AcknowledgementState == "ACKNOWLEDGEMENT_STATE_PENDING" && (status == "active" || status == "grace") {
		if err := s.google.Acknowledge(ctx, gotProduct, token); err != nil {
			// Not fatal: entitlement is stored; acknowledgement is retried on the next verify/webhook.
			slog.WarnContext(ctx, "google acknowledge failed", "err", err)
		}
	}
	return s.entitlement(ctx, sub)
}

// supersede marks an upgraded/downgraded (linked) purchase token as expired.
func (s *Service) supersede(ctx context.Context, oldToken string) {
	old, err := s.q.GetSubscriptionByTransaction(ctx, dbq.GetSubscriptionByTransactionParams{Platform: "google", OriginalTransactionID: oldToken})
	if err != nil {
		return
	}
	_, _ = s.q.UpdateSubscriptionStatus(ctx, dbq.UpdateSubscriptionStatusParams{
		Platform: "google", OriginalTransactionID: oldToken, Status: "expired", ExpiresAt: old.ExpiresAt, ProductID: old.ProductID,
	})
}

// HandleAppleNotification processes an App Store Server Notification V2.
func (s *Service) HandleAppleNotification(ctx context.Context, signedPayload string) error {
	if s.apple == nil || s.cfg.AppleBundleID == "" {
		return ErrNotConfigured
	}
	payload, err := s.apple.Verify(signedPayload)
	if err != nil {
		return err
	}
	var n AppleNotification
	if err := json.Unmarshal(payload, &n); err != nil {
		return fmt.Errorf("%w: notification payload", ErrInvalidSignature)
	}
	if n.Data.BundleID != s.cfg.AppleBundleID {
		return ErrMismatch
	}
	if n.Data.SignedTransactionInfo == "" {
		return nil // e.g. TEST notifications
	}
	tx, err := s.appleTransaction(n.Data.SignedTransactionInfo)
	if err != nil {
		return err
	}
	status, exp := appleStatus(tx, n.NotificationType, s.now())
	existing, err := s.q.GetSubscriptionByTransaction(ctx, dbq.GetSubscriptionByTransactionParams{Platform: "apple", OriginalTransactionID: tx.OriginalTransactionID})
	switch {
	case err == nil:
		_, err = s.q.UpdateSubscriptionStatus(ctx, dbq.UpdateSubscriptionStatusParams{
			Platform: "apple", OriginalTransactionID: tx.OriginalTransactionID, Status: status, ExpiresAt: exp, ProductID: tx.ProductID,
		})
		_ = existing
		return err
	case errors.Is(err, pgx.ErrNoRows):
		uid, perr := uuid.Parse(tx.AppAccountToken)
		if perr != nil {
			return nil // unknown purchase with no account link: nothing to update
		}
		return s.upsertForKnownUser(ctx, uid, "apple", tx.ProductID, status, exp, tx.OriginalTransactionID)
	default:
		return err
	}
}

// pubsubPush is the Pub/Sub push envelope.
type pubsubPush struct {
	Message struct {
		Data      string `json:"data"`
		MessageID string `json:"messageId"`
	} `json:"message"`
	Subscription string `json:"subscription"`
}

type googleRTDN struct {
	PackageName              string `json:"packageName"`
	SubscriptionNotification *struct {
		NotificationType int    `json:"notificationType"`
		PurchaseToken    string `json:"purchaseToken"`
		SubscriptionID   string `json:"subscriptionId"`
	} `json:"subscriptionNotification"`
}

// HandleGoogleNotification processes a Real-time Developer Notification. The state is always
// re-fetched from the Play API; the notification content itself is not trusted.
func (s *Service) HandleGoogleNotification(ctx context.Context, bearer string, body []byte) error {
	if s.google == nil || s.pubsub == nil {
		return ErrNotConfigured
	}
	id, err := s.pubsub.Verify(ctx, bearer, "")
	if err != nil || !id.EmailVerified || id.Email != s.cfg.PubSubServiceAccount {
		return ErrUnauthorized
	}
	var push pubsubPush
	if err := json.Unmarshal(body, &push); err != nil {
		return fmt.Errorf("%w: push envelope", ErrMismatch)
	}
	data, err := base64.StdEncoding.DecodeString(push.Message.Data)
	if err != nil {
		return fmt.Errorf("%w: push data", ErrMismatch)
	}
	var n googleRTDN
	if err := json.Unmarshal(data, &n); err != nil {
		return fmt.Errorf("%w: rtdn", ErrMismatch)
	}
	if n.PackageName != s.cfg.GooglePackageName {
		return ErrMismatch
	}
	if n.SubscriptionNotification == nil {
		return nil // one-time product or test notification
	}
	token := n.SubscriptionNotification.PurchaseToken
	gs, err := s.google.GetSubscription(ctx, token)
	if errors.Is(err, ErrStoreRejected) {
		return nil
	}
	if err != nil {
		return err
	}
	status, productID, exp := googleStatus(gs)
	uid, ok := s.googleOwner(ctx, token, gs)
	if !ok {
		return nil
	}
	if err := s.upsertForKnownUser(ctx, uid, "google", productID, status, exp, token); err != nil {
		return err
	}
	if gs.LinkedPurchaseToken != "" {
		s.supersede(ctx, gs.LinkedPurchaseToken)
	}
	return nil
}

func (s *Service) googleOwner(ctx context.Context, token string, gs GoogleSubscription) (uuid.UUID, bool) {
	for _, t := range []string{token, gs.LinkedPurchaseToken} {
		if t == "" {
			continue
		}
		if sub, err := s.q.GetSubscriptionByTransaction(ctx, dbq.GetSubscriptionByTransactionParams{Platform: "google", OriginalTransactionID: t}); err == nil {
			return sub.UserID, true
		}
	}
	if uid, err := uuid.Parse(gs.ExternalAccountIdentifiers.ObfuscatedExternalAccountID); err == nil {
		return uid, true
	}
	return uuid.Nil, false
}

func (s *Service) upsertForKnownUser(ctx context.Context, uid uuid.UUID, platform, productID, status string, exp *time.Time, txID string) error {
	if _, err := s.q.GetUserByID(ctx, uid); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		return err
	}
	_, err := s.q.UpsertSubscription(ctx, dbq.UpsertSubscriptionParams{
		UserID: uid, Platform: platform, ProductID: productID, Status: status, ExpiresAt: exp, OriginalTransactionID: txID,
	})
	return err
}
