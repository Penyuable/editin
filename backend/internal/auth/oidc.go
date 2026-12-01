package auth

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"slices"
	"sync"

	"github.com/coreos/go-oidc/v3/oidc"
)

// Identity is the verified subset of an ID token we use.
type Identity struct {
	Subject       string
	Email         string
	EmailVerified bool
	Name          string
}

// IDTokenVerifier verifies third-party ID tokens (Google, Apple).
type IDTokenVerifier interface {
	Verify(ctx context.Context, rawIDToken, rawNonce string) (Identity, error)
}

// ErrIDToken is returned when an ID token fails verification.
var ErrIDToken = errors.New("id token verification failed")

// OIDCVerifier verifies ID tokens against an OIDC issuer's JWKS and a list of allowed audiences.
type OIDCVerifier struct {
	issuer    string
	audiences []string
	// hashedNonce: Apple puts sha256(rawNonce) hex into the token; Google puts the raw nonce.
	hashedNonce bool

	mu       sync.Mutex
	verifier *oidc.IDTokenVerifier
}

// NewGoogleVerifier verifies Google Sign-In ID tokens.
func NewGoogleVerifier(clientIDs []string) *OIDCVerifier {
	return &OIDCVerifier{issuer: "https://accounts.google.com", audiences: clientIDs}
}

// NewAppleVerifier verifies Sign in with Apple ID tokens.
func NewAppleVerifier(clientIDs []string) *OIDCVerifier {
	return &OIDCVerifier{issuer: "https://appleid.apple.com", audiences: clientIDs, hashedNonce: true}
}

// getVerifier lazily runs OIDC discovery; a failed discovery is retried on the next call.
func (v *OIDCVerifier) getVerifier(ctx context.Context) (*oidc.IDTokenVerifier, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.verifier != nil {
		return v.verifier, nil
	}
	// Discovery uses a non-cancelling context so the cached key set outlives this request.
	p, err := oidc.NewProvider(context.WithoutCancel(ctx), v.issuer)
	if err != nil {
		return nil, fmt.Errorf("oidc discovery %s: %w", v.issuer, err)
	}
	// Audience is checked manually because we accept several client ids (iOS, Android, web).
	v.verifier = p.Verifier(&oidc.Config{SkipClientIDCheck: true})
	return v.verifier, nil
}

// Verify implements IDTokenVerifier.
func (v *OIDCVerifier) Verify(ctx context.Context, raw, rawNonce string) (Identity, error) {
	if len(v.audiences) == 0 {
		return Identity{}, fmt.Errorf("%w: provider not configured", ErrIDToken)
	}
	verifier, err := v.getVerifier(ctx)
	if err != nil {
		return Identity{}, err
	}
	tok, err := verifier.Verify(ctx, raw)
	if err != nil {
		return Identity{}, fmt.Errorf("%w: %w", ErrIDToken, err)
	}
	if !slices.ContainsFunc(tok.Audience, func(a string) bool { return slices.Contains(v.audiences, a) }) {
		return Identity{}, fmt.Errorf("%w: audience not allowed", ErrIDToken)
	}
	var claims struct {
		Email         string `json:"email"`
		EmailVerified any    `json:"email_verified"` // Apple sends "true" as a string
		Name          string `json:"name"`
		Nonce         string `json:"nonce"`
	}
	if err := tok.Claims(&claims); err != nil {
		return Identity{}, fmt.Errorf("%w: claims: %w", ErrIDToken, err)
	}
	if rawNonce != "" || claims.Nonce != "" {
		want := rawNonce
		if v.hashedNonce {
			h := sha256.Sum256([]byte(rawNonce))
			want = hex.EncodeToString(h[:])
		}
		if subtle.ConstantTimeCompare([]byte(want), []byte(claims.Nonce)) != 1 {
			return Identity{}, fmt.Errorf("%w: nonce mismatch", ErrIDToken)
		}
	}
	verified := claims.EmailVerified == true || claims.EmailVerified == "true"
	return Identity{Subject: tok.Subject, Email: claims.Email, EmailVerified: verified, Name: claims.Name}, nil
}
