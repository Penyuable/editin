package auth

import (
	"bytes"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestAccessTokenRoundTrip(t *testing.T) {
	tok := NewTokens(bytes.Repeat([]byte("k"), 32), "test", 15*time.Minute)
	id := uuid.New()
	raw, exp, err := tok.Issue(id)
	if err != nil {
		t.Fatal(err)
	}
	if d := time.Until(exp); d < 14*time.Minute || d > 15*time.Minute {
		t.Fatalf("access TTL should be 15m, got %v", d)
	}
	got, err := tok.Parse(raw)
	if err != nil || got != id {
		t.Fatalf("parse: %v %v", got, err)
	}
}

func TestAccessTokenRejects(t *testing.T) {
	secret := bytes.Repeat([]byte("k"), 32)
	tok := NewTokens(secret, "test", 15*time.Minute)
	raw, _, _ := tok.Issue(uuid.New())

	other := NewTokens(bytes.Repeat([]byte("x"), 32), "test", 15*time.Minute)
	if _, err := other.Parse(raw); err == nil {
		t.Fatal("token signed with another secret accepted")
	}
	wrongIss := NewTokens(secret, "other", 15*time.Minute)
	if _, err := wrongIss.Parse(raw); err == nil {
		t.Fatal("token with wrong issuer accepted")
	}
	expired := NewTokens(secret, "test", 15*time.Minute)
	expired.now = func() time.Time { return time.Now().Add(16 * time.Minute) }
	if _, err := expired.Parse(raw); err == nil {
		t.Fatal("expired token accepted")
	}
	// alg=none must be rejected.
	if _, err := tok.Parse("eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0."); err == nil {
		t.Fatal("alg none accepted")
	}
}

func TestPasswordHash(t *testing.T) {
	h, err := HashPassword("correct horse")
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := VerifyPassword("correct horse", h); !ok || err != nil {
		t.Fatalf("verify good: %v %v", ok, err)
	}
	if ok, _ := VerifyPassword("wrong", h); ok {
		t.Fatal("wrong password accepted")
	}
	if _, err := VerifyPassword("x", "$bcrypt$nope"); err == nil {
		t.Fatal("malformed hash accepted")
	}
}

func TestRefreshTokenHash(t *testing.T) {
	tok, hash, err := NewRefreshToken()
	if err != nil {
		t.Fatal(err)
	}
	if len(tok) < 40 || !bytes.Equal(HashRefreshToken(tok), hash) {
		t.Fatal("refresh token/hash mismatch")
	}
	if bytes.Contains(hash, []byte(tok)) {
		t.Fatal("hash must not contain the token")
	}
}
