package billing

import (
	"errors"
	"strings"
	"testing"
	"time"

	"klipr/backend/internal/billing/billingtest"
)

func TestAppleJWSVerify(t *testing.T) {
	chain, err := billingtest.NewChain(true)
	if err != nil {
		t.Fatal(err)
	}
	v := NewAppleJWSVerifierWithRoot(chain.Root)
	jws := chain.Sign(map[string]any{"productId": "pro_monthly"})

	payload, err := v.Verify(jws)
	if err != nil {
		t.Fatalf("valid JWS rejected: %v", err)
	}
	if !strings.Contains(string(payload), "pro_monthly") {
		t.Fatalf("payload not returned: %s", payload)
	}

	t.Run("tampered payload", func(t *testing.T) {
		parts := strings.Split(jws, ".")
		other := strings.Split(chain.Sign(map[string]any{"productId": "free"}), ".")
		forged := parts[0] + "." + other[1] + "." + parts[2]
		if _, err := v.Verify(forged); !errors.Is(err, ErrInvalidSignature) {
			t.Fatalf("expected ErrInvalidSignature, got %v", err)
		}
	})
	t.Run("untrusted root", func(t *testing.T) {
		other, _ := billingtest.NewChain(true)
		if _, err := NewAppleJWSVerifierWithRoot(other.Root).Verify(jws); !errors.Is(err, ErrInvalidSignature) {
			t.Fatalf("expected chain failure, got %v", err)
		}
	})
	t.Run("missing apple markers", func(t *testing.T) {
		noMarkers, _ := billingtest.NewChain(false)
		if _, err := NewAppleJWSVerifierWithRoot(noMarkers.Root).Verify(noMarkers.Sign(map[string]any{})); !errors.Is(err, ErrInvalidSignature) {
			t.Fatalf("expected marker failure, got %v", err)
		}
	})
	t.Run("garbage", func(t *testing.T) {
		for _, s := range []string{"", "a.b", "a.b.c", "x.y.z.w"} {
			if _, err := v.Verify(s); err == nil {
				t.Fatalf("accepted %q", s)
			}
		}
	})
}

func TestEmbeddedAppleRoot(t *testing.T) {
	if _, err := NewAppleJWSVerifier(); err != nil {
		t.Fatal(err)
	}
}

func TestAppleStatus(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	future := now.Add(time.Hour).UnixMilli()
	past := now.Add(-time.Hour).UnixMilli()
	cases := []struct {
		tx   AppleTransaction
		typ  string
		want string
	}{
		{AppleTransaction{ExpiresDate: future}, "", "active"},
		{AppleTransaction{ExpiresDate: past}, "", "expired"},
		{AppleTransaction{ExpiresDate: future, RevocationDate: past}, "", "revoked"},
		{AppleTransaction{ExpiresDate: future}, "REFUND", "revoked"},
		{AppleTransaction{ExpiresDate: future}, "DID_FAIL_TO_RENEW", "grace"},
		{AppleTransaction{}, "", "active"},
	}
	for _, c := range cases {
		if got, _ := appleStatus(c.tx, c.typ, now); got != c.want {
			t.Errorf("%+v %s: got %s want %s", c.tx, c.typ, got, c.want)
		}
	}
}

func TestGoogleStatus(t *testing.T) {
	s := GoogleSubscription{SubscriptionState: "SUBSCRIPTION_STATE_IN_GRACE_PERIOD"}
	s.LineItems = append(s.LineItems, struct {
		ProductID  string `json:"productId"`
		ExpiryTime string `json:"expiryTime"`
	}{"pro_monthly", "2030-01-01T00:00:00Z"})
	st, pid, exp := googleStatus(s)
	if st != "grace" || pid != "pro_monthly" || exp == nil || exp.Year() != 2030 {
		t.Fatalf("got %s %s %v", st, pid, exp)
	}
}
