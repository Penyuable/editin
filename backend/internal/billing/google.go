package billing

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"

	"golang.org/x/oauth2"
	"golang.org/x/oauth2/google"
)

// GoogleSubscription is the subset of SubscriptionPurchaseV2 we use.
type GoogleSubscription struct {
	SubscriptionState    string `json:"subscriptionState"`
	AcknowledgementState string `json:"acknowledgementState"`
	LinkedPurchaseToken  string `json:"linkedPurchaseToken"`
	LineItems            []struct {
		ProductID  string `json:"productId"`
		ExpiryTime string `json:"expiryTime"`
	} `json:"lineItems"`
	ExternalAccountIdentifiers struct {
		ObfuscatedExternalAccountID string `json:"obfuscatedExternalAccountId"`
	} `json:"externalAccountIdentifiers"`
}

// GooglePlay is the subset of the Android Publisher API we call.
type GooglePlay interface {
	GetSubscription(ctx context.Context, purchaseToken string) (GoogleSubscription, error)
	Acknowledge(ctx context.Context, productID, purchaseToken string) error
}

// ErrStoreRejected means the store says the purchase is not valid.
var ErrStoreRejected = errors.New("store rejected purchase")

// GooglePlayAPI calls androidpublisher v3 with a service account.
type GooglePlayAPI struct {
	packageName string
	client      *http.Client
	base        string
}

// NewGooglePlayAPI builds a client from a service-account JSON key.
func NewGooglePlayAPI(ctx context.Context, packageName string, serviceAccountJSON []byte) (*GooglePlayAPI, error) {
	creds, err := google.CredentialsFromJSONWithType(ctx, serviceAccountJSON, google.ServiceAccount, "https://www.googleapis.com/auth/androidpublisher")
	if err != nil {
		return nil, fmt.Errorf("google credentials: %w", err)
	}
	c := oauth2.NewClient(context.WithoutCancel(ctx), creds.TokenSource)
	c.Timeout = 15 * time.Second
	return &GooglePlayAPI{packageName: packageName, client: c, base: "https://androidpublisher.googleapis.com/androidpublisher/v3"}, nil
}

// GetSubscription implements GooglePlay.
func (g *GooglePlayAPI) GetSubscription(ctx context.Context, token string) (GoogleSubscription, error) {
	u := fmt.Sprintf("%s/applications/%s/purchases/subscriptionsv2/tokens/%s", g.base, url.PathEscape(g.packageName), url.PathEscape(token))
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, u, nil) //nolint:gosec // fixed Google host; path segments escaped
	resp, err := g.client.Do(req)                                     //nolint:gosec // see above
	if err != nil {
		return GoogleSubscription{}, err
	}
	defer func() { _ = resp.Body.Close() }()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	switch resp.StatusCode {
	case http.StatusOK:
	case http.StatusNotFound, http.StatusGone, http.StatusBadRequest:
		return GoogleSubscription{}, ErrStoreRejected
	default:
		return GoogleSubscription{}, fmt.Errorf("androidpublisher: status %d", resp.StatusCode)
	}
	var s GoogleSubscription
	if err := json.Unmarshal(body, &s); err != nil {
		return GoogleSubscription{}, fmt.Errorf("androidpublisher decode: %w", err)
	}
	return s, nil
}

// Acknowledge implements GooglePlay (purchases must be acknowledged within 3 days or are refunded).
func (g *GooglePlayAPI) Acknowledge(ctx context.Context, productID, token string) error {
	u := fmt.Sprintf("%s/applications/%s/purchases/subscriptions/%s/tokens/%s:acknowledge", g.base,
		url.PathEscape(g.packageName), url.PathEscape(productID), url.PathEscape(token))
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, u, nil) //nolint:gosec // fixed Google host; path segments escaped
	resp, err := g.client.Do(req)                                      //nolint:gosec // see above
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("acknowledge: status %d", resp.StatusCode)
	}
	return nil
}

// googleStatus maps subscriptionState to our status.
func googleStatus(s GoogleSubscription) (status, productID string, expires *time.Time) {
	for _, li := range s.LineItems {
		productID = li.ProductID
		if t, err := time.Parse(time.RFC3339Nano, li.ExpiryTime); err == nil {
			if expires == nil || t.After(*expires) {
				t := t.UTC()
				expires = &t
			}
		}
	}
	switch s.SubscriptionState {
	case "SUBSCRIPTION_STATE_ACTIVE":
		status = "active"
	case "SUBSCRIPTION_STATE_CANCELED":
		// Cancelled but not yet expired: still entitled until expiryTime.
		status = "active"
	case "SUBSCRIPTION_STATE_IN_GRACE_PERIOD":
		status = "grace"
	case "SUBSCRIPTION_STATE_ON_HOLD", "SUBSCRIPTION_STATE_PAUSED":
		status = "paused"
	case "SUBSCRIPTION_STATE_EXPIRED":
		status = "expired"
	default: // PENDING, PENDING_PURCHASE_CANCELED, UNSPECIFIED
		status = "expired"
	}
	return status, productID, expires
}
