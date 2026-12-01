package billing

import (
	"crypto/ecdsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/asn1"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"time"

	_ "embed"
)

//go:embed certs/AppleRootCA-G3.cer
var appleRootG3 []byte

// ErrInvalidSignature is returned for JWS payloads that fail verification.
var ErrInvalidSignature = errors.New("invalid signed payload")

// Apple marker OIDs required on StoreKit signing certificates.
var (
	oidAppleLeaf         = asn1.ObjectIdentifier{1, 2, 840, 113635, 100, 6, 11, 1}
	oidAppleIntermediate = asn1.ObjectIdentifier{1, 2, 840, 113635, 100, 6, 2, 1}
)

// AppleJWSVerifier verifies App Store JWS (StoreKit 2 transactions and Server Notifications V2):
// ES256 signature by the x5c leaf, chained to Apple Root CA - G3.
type AppleJWSVerifier struct {
	roots *x509.CertPool
	now   func() time.Time
}

// NewAppleJWSVerifier uses the embedded Apple Root CA - G3.
func NewAppleJWSVerifier() (*AppleJWSVerifier, error) {
	root, err := x509.ParseCertificate(appleRootG3)
	if err != nil {
		return nil, fmt.Errorf("parse apple root: %w", err)
	}
	return NewAppleJWSVerifierWithRoot(root), nil
}

// NewAppleJWSVerifierWithRoot allows tests to inject their own root.
func NewAppleJWSVerifierWithRoot(root *x509.Certificate) *AppleJWSVerifier {
	pool := x509.NewCertPool()
	pool.AddCert(root)
	return &AppleJWSVerifier{roots: pool, now: time.Now}
}

// Verify checks the JWS and returns its decoded payload.
func (v *AppleJWSVerifier) Verify(jws string) ([]byte, error) {
	parts := strings.Split(jws, ".")
	if len(parts) != 3 {
		return nil, fmt.Errorf("%w: not a compact JWS", ErrInvalidSignature)
	}
	hdrRaw, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, fmt.Errorf("%w: header encoding", ErrInvalidSignature)
	}
	var hdr struct {
		Alg string   `json:"alg"`
		X5c []string `json:"x5c"`
	}
	if err := json.Unmarshal(hdrRaw, &hdr); err != nil || hdr.Alg != "ES256" || len(hdr.X5c) < 2 {
		return nil, fmt.Errorf("%w: header", ErrInvalidSignature)
	}
	certs := make([]*x509.Certificate, 0, len(hdr.X5c))
	for _, c := range hdr.X5c {
		der, err := base64.StdEncoding.DecodeString(c)
		if err != nil {
			return nil, fmt.Errorf("%w: x5c encoding", ErrInvalidSignature)
		}
		cert, err := x509.ParseCertificate(der)
		if err != nil {
			return nil, fmt.Errorf("%w: x5c parse", ErrInvalidSignature)
		}
		certs = append(certs, cert)
	}
	leaf, intermediate := certs[0], certs[1]
	if !hasExtension(leaf, oidAppleLeaf) || !hasExtension(intermediate, oidAppleIntermediate) {
		return nil, fmt.Errorf("%w: missing Apple certificate markers", ErrInvalidSignature)
	}
	inter := x509.NewCertPool()
	inter.AddCert(intermediate)
	if _, err := leaf.Verify(x509.VerifyOptions{
		Roots: v.roots, Intermediates: inter, CurrentTime: v.now(),
		KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageAny},
	}); err != nil {
		return nil, fmt.Errorf("%w: chain: %w", ErrInvalidSignature, err)
	}
	pub, ok := leaf.PublicKey.(*ecdsa.PublicKey)
	if !ok {
		return nil, fmt.Errorf("%w: leaf key type", ErrInvalidSignature)
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || len(sig) != 64 {
		return nil, fmt.Errorf("%w: signature encoding", ErrInvalidSignature)
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	r, s := new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])
	if !ecdsa.Verify(pub, digest[:], r, s) {
		return nil, fmt.Errorf("%w: signature", ErrInvalidSignature)
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, fmt.Errorf("%w: payload encoding", ErrInvalidSignature)
	}
	return payload, nil
}

func hasExtension(c *x509.Certificate, oid asn1.ObjectIdentifier) bool {
	for _, e := range c.Extensions {
		if e.Id.Equal(oid) {
			return true
		}
	}
	return false
}

// AppleTransaction is the subset of JWSTransactionDecodedPayload we use.
type AppleTransaction struct {
	OriginalTransactionID string `json:"originalTransactionId"`
	TransactionID         string `json:"transactionId"`
	ProductID             string `json:"productId"`
	BundleID              string `json:"bundleId"`
	ExpiresDate           int64  `json:"expiresDate"`    // ms since epoch
	RevocationDate        int64  `json:"revocationDate"` // ms since epoch
	Environment           string `json:"environment"`
	Type                  string `json:"type"`
	AppAccountToken       string `json:"appAccountToken"`
}

// AppleNotification is the subset of ResponseBodyV2DecodedPayload we use.
type AppleNotification struct {
	NotificationType string `json:"notificationType"`
	Subtype          string `json:"subtype"`
	Data             struct {
		BundleID              string `json:"bundleId"`
		Environment           string `json:"environment"`
		SignedTransactionInfo string `json:"signedTransactionInfo"`
		SignedRenewalInfo     string `json:"signedRenewalInfo"`
		Status                int    `json:"status"`
	} `json:"data"`
}

// appleStatus maps a transaction (+ optional notification type) to our subscription status.
func appleStatus(tx AppleTransaction, notificationType string, now time.Time) (string, *time.Time) {
	var exp *time.Time
	if tx.ExpiresDate > 0 {
		t := time.UnixMilli(tx.ExpiresDate).UTC()
		exp = &t
	}
	switch {
	case tx.RevocationDate > 0 || notificationType == "REFUND" || notificationType == "REVOKE":
		return "revoked", exp
	case notificationType == "DID_FAIL_TO_RENEW" && exp != nil && exp.After(now):
		return "grace", exp
	case exp == nil:
		// Non-consumable / lifetime purchase.
		return "active", nil
	case exp.After(now):
		return "active", exp
	default:
		return "expired", exp
	}
}
