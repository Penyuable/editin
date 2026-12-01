package ratelimit

import (
	"context"
	"testing"
	"time"
)

func TestMemoryFixedWindow(t *testing.T) {
	now := time.Unix(1000, 0)
	m := NewMemory(3, time.Minute)
	m.now = func() time.Time { return now }
	ctx := context.Background()

	for i := 0; i < 3; i++ {
		ok, _, _ := m.Allow(ctx, "ip")
		if !ok {
			t.Fatalf("request %d should be allowed", i)
		}
	}
	ok, retry, _ := m.Allow(ctx, "ip")
	if ok || retry != time.Minute {
		t.Fatalf("4th request: allowed=%v retry=%v", ok, retry)
	}
	if ok, _, _ := m.Allow(ctx, "other"); !ok {
		t.Fatal("keys must be independent")
	}
	now = now.Add(time.Minute)
	if ok, _, _ := m.Allow(ctx, "ip"); !ok {
		t.Fatal("new window should allow")
	}
}
