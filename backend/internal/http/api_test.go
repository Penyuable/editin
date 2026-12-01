package httpapi_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"klipr/backend/internal/asset"
	"klipr/backend/internal/auth"
	"klipr/backend/internal/billing"
	"klipr/backend/internal/billing/billingtest"
	"klipr/backend/internal/db/dbq"
	httpapi "klipr/backend/internal/http"
	"klipr/backend/internal/platform/ratelimit"
	"klipr/backend/internal/platform/storage"
	"klipr/backend/internal/project"
	"klipr/backend/internal/testutil"
)

// fakeVerifier maps raw ID tokens to identities.
type fakeVerifier map[string]auth.Identity

func (f fakeVerifier) Verify(_ context.Context, raw, _ string) (auth.Identity, error) {
	if id, ok := f[raw]; ok {
		return id, nil
	}
	return auth.Identity{}, auth.ErrIDToken
}

type fakePlay struct {
	subs  map[string]billing.GoogleSubscription
	acked []string
}

func (f *fakePlay) GetSubscription(_ context.Context, token string) (billing.GoogleSubscription, error) {
	s, ok := f.subs[token]
	if !ok {
		return billing.GoogleSubscription{}, billing.ErrStoreRejected
	}
	return s, nil
}

func (f *fakePlay) Acknowledge(_ context.Context, _, token string) error {
	f.acked = append(f.acked, token)
	return nil
}

type env struct {
	t     *testing.T
	srv   *httptest.Server
	pool  *pgxpool.Pool
	store *storage.Memory
	chain *billingtest.Chain
	play  *fakePlay
}

const bundleID = "app.klipr.mobile"

func newEnv(t *testing.T, authLimit int) *env {
	t.Helper()
	pool := testutil.NewDB(t)
	store := storage.NewMemory("https://storage.test/bucket")
	chain, err := billingtest.NewChain(true)
	if err != nil {
		t.Fatal(err)
	}
	play := &fakePlay{subs: map[string]billing.GoogleSubscription{}}
	google := fakeVerifier{
		"g-alice": {Subject: "g-sub-alice", Email: "alice.g@example.com", EmailVerified: true, Name: "Alice G"},
		"g-taken": {Subject: "g-sub-taken", Email: "taken@example.com", EmailVerified: true},
	}
	apple := fakeVerifier{"a-bob": {Subject: "a-sub-bob", Email: "", Name: ""}}
	pubsub := fakeVerifier{"pubsub-ok": {Subject: "x", Email: "rtdn@klipr.iam.gserviceaccount.com", EmailVerified: true}}

	tokens := auth.NewTokens(bytes.Repeat([]byte("s"), 32), "test", 15*time.Minute)
	authSvc := auth.NewService(pool, tokens, 30*24*time.Hour, google, apple)
	billSvc := billing.NewService(pool, billing.Config{
		AppleBundleID: bundleID, AppleEnvironment: "Sandbox", GooglePackageName: bundleID,
		PubSubServiceAccount: "rtdn@klipr.iam.gserviceaccount.com",
	}, billing.NewAppleJWSVerifierWithRoot(chain.Root), play, pubsub)

	h := httpapi.NewRouter(httpapi.Deps{
		Auth: authSvc, Projects: project.NewHandler(pool), Assets: asset.NewHandler(pool, store, 15*time.Minute),
		Billing: billing.NewHandler(billSvc), Queries: dbq.New(pool), Store: store,
		AuthLimiter: ratelimit.NewMemory(authLimit, time.Minute),
	})
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	return &env{t: t, srv: srv, pool: pool, store: store, chain: chain, play: play}
}

type resp struct {
	status int
	header http.Header
	body   map[string]any
	raw    []byte
}

func (e *env) do(method, path, token string, body any, headers ...string) resp {
	e.t.Helper()
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, e.srv.URL+path, rd)
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	for i := 0; i+1 < len(headers); i += 2 {
		req.Header.Set(headers[i], headers[i+1])
	}
	r, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer func() { _ = r.Body.Close() }()
	raw, _ := io.ReadAll(r.Body)
	out := resp{status: r.StatusCode, header: r.Header, raw: raw}
	_ = json.Unmarshal(raw, &out.body)
	return out
}

func (e *env) expect(r resp, status int) resp {
	e.t.Helper()
	if r.status != status {
		e.t.Fatalf("expected %d, got %d: %s", status, r.status, r.raw)
	}
	return r
}

func str(m map[string]any, path ...string) string {
	var cur any = m
	for _, p := range path {
		mm, _ := cur.(map[string]any)
		cur = mm[p]
	}
	s, _ := cur.(string)
	return s
}

func (e *env) register(email string) (access, refresh, id string) {
	r := e.expect(e.do("POST", "/v1/auth/register", "", map[string]any{"email": email, "password": "password123", "name": "N"}), 201)
	return str(r.body, "accessToken"), str(r.body, "refreshToken"), str(r.body, "user", "id")
}

func TestHealthz(t *testing.T) {
	e := newEnv(t, 100)
	r := e.expect(e.do("GET", "/healthz", "", nil), 200)
	if r.body["status"] != "ok" {
		t.Fatalf("body %s", r.raw)
	}
}

func TestAuthEmailFlow(t *testing.T) {
	e := newEnv(t, 1000)
	access, refresh, _ := e.register("Alice@Example.com")

	// Duplicate email (case-insensitive) is rejected.
	e.expect(e.do("POST", "/v1/auth/register", "", map[string]any{"email": "alice@example.com", "password": "password123"}), 409)
	// Validation.
	e.expect(e.do("POST", "/v1/auth/register", "", map[string]any{"email": "bad", "password": "password123"}), 400)
	e.expect(e.do("POST", "/v1/auth/register", "", map[string]any{"email": "x@example.com", "password": "short"}), 400)
	e.expect(e.do("POST", "/v1/auth/register", "", map[string]any{"email": "x@example.com", "password": "password123", "admin": true}), 400)

	// Login.
	e.expect(e.do("POST", "/v1/auth/login", "", map[string]any{"email": "alice@example.com", "password": "wrong-pass"}), 401)
	e.expect(e.do("POST", "/v1/auth/login", "", map[string]any{"email": "nobody@example.com", "password": "password123"}), 401)
	e.expect(e.do("POST", "/v1/auth/login", "", map[string]any{"email": "alice@example.com", "password": "password123"}), 200)

	// /me requires a valid token and reports pro=false.
	e.expect(e.do("GET", "/v1/me", "", nil), 401)
	e.expect(e.do("GET", "/v1/me", "garbage", nil), 401)
	me := e.expect(e.do("GET", "/v1/me", access, nil), 200)
	if me.body["pro"] != false || str(me.body, "email") != "alice@example.com" {
		t.Fatalf("me: %s", me.raw)
	}

	// Refresh rotates; the old token is revoked; reusing it revokes the whole family.
	r1 := e.expect(e.do("POST", "/v1/auth/refresh", "", map[string]any{"refreshToken": refresh}), 200)
	newRefresh := str(r1.body, "refreshToken")
	if newRefresh == refresh {
		t.Fatal("refresh token not rotated")
	}
	e.expect(e.do("POST", "/v1/auth/refresh", "", map[string]any{"refreshToken": refresh}), 401)    // reuse
	e.expect(e.do("POST", "/v1/auth/refresh", "", map[string]any{"refreshToken": newRefresh}), 401) // family revoked

	// Logout revokes.
	l := e.expect(e.do("POST", "/v1/auth/login", "", map[string]any{"email": "alice@example.com", "password": "password123"}), 200)
	rt := str(l.body, "refreshToken")
	e.expect(e.do("POST", "/v1/auth/logout", "", map[string]any{"refreshToken": rt}), 204)
	e.expect(e.do("POST", "/v1/auth/refresh", "", map[string]any{"refreshToken": rt}), 401)

	// Refresh tokens are stored hashed only.
	var n int
	if err := e.pool.QueryRow(context.Background(), "SELECT count(*) FROM sessions WHERE refresh_token_hash = $1", []byte(rt)).Scan(&n); err != nil || n != 0 {
		t.Fatalf("raw refresh token found in DB (n=%d err=%v)", n, err)
	}
}

func TestDeleteAccount(t *testing.T) {
	e := newEnv(t, 1000)
	tok, refresh, uid := e.register("gone@example.com")
	other, _, otherUID := e.register("stays@example.com")
	id := "prj_DELETEME00001"
	e.expect(e.do("PUT", "/v1/projects/"+id, tok, projectDoc(id, "x"), "If-Match", "0"), 201)
	e.store.Put("users/"+uid+"/media/abc", 10)
	e.store.Put("users/"+otherUID+"/media/abc", 10)

	e.expect(e.do("DELETE", "/v1/me", tok, map[string]any{"confirm": "yes"}), 400)
	e.expect(e.do("DELETE", "/v1/me", tok, map[string]any{"confirm": "DELETE"}), 204)

	// Everything of the deleted user is gone; the other user is untouched.
	e.expect(e.do("POST", "/v1/auth/refresh", "", map[string]any{"refreshToken": refresh}), 401)
	e.expect(e.do("GET", "/v1/me", tok, nil), 401)
	var n int
	_ = e.pool.QueryRow(context.Background(), "SELECT count(*) FROM projects WHERE id = $1", id).Scan(&n)
	if n != 0 {
		t.Fatal("projects not deleted")
	}
	if _, err := e.store.Stat(context.Background(), "users/"+uid+"/media/abc"); err == nil {
		t.Fatal("storage objects not deleted")
	}
	if _, err := e.store.Stat(context.Background(), "users/"+otherUID+"/media/abc"); err != nil {
		t.Fatal("other user's objects must stay")
	}
	e.expect(e.do("GET", "/v1/me", other, nil), 200)
	e.expect(e.do("POST", "/v1/auth/register", "", map[string]any{"email": "gone@example.com", "password": "password123"}), 201)
}

func TestOAuth(t *testing.T) {
	e := newEnv(t, 1000)
	r := e.expect(e.do("POST", "/v1/auth/oauth/google", "", map[string]any{"idToken": "g-alice"}), 200)
	id1 := str(r.body, "user", "id")
	if str(r.body, "user", "authProvider") != "google" || str(r.body, "user", "name") != "Alice G" {
		t.Fatalf("google user: %s", r.raw)
	}
	r = e.expect(e.do("POST", "/v1/auth/oauth/google", "", map[string]any{"idToken": "g-alice"}), 200)
	if str(r.body, "user", "id") != id1 {
		t.Fatal("same subject must map to same user")
	}
	e.expect(e.do("POST", "/v1/auth/oauth/google", "", map[string]any{"idToken": "forged"}), 401)

	// No auto-linking to an existing email account.
	e.register("taken@example.com")
	e.expect(e.do("POST", "/v1/auth/oauth/google", "", map[string]any{"idToken": "g-taken"}), 409)

	// Apple: hidden email, name supplied by the client on first sign-in.
	r = e.expect(e.do("POST", "/v1/auth/oauth/apple", "", map[string]any{"idToken": "a-bob", "name": "Bob"}), 200)
	if str(r.body, "user", "name") != "Bob" || r.body["user"].(map[string]any)["email"] != nil {
		t.Fatalf("apple user: %s", r.raw)
	}
}

func TestAuthRateLimit(t *testing.T) {
	e := newEnv(t, 5)
	for i := 0; i < 5; i++ {
		e.expect(e.do("POST", "/v1/auth/login", "", map[string]any{"email": "a@example.com", "password": "password123"}), 401)
	}
	r := e.expect(e.do("POST", "/v1/auth/login", "", map[string]any{"email": "a@example.com", "password": "password123"}), 429)
	if r.header.Get("Retry-After") == "" {
		t.Fatal("missing Retry-After")
	}
	// Non-auth endpoints are not limited by the auth limiter.
	e.expect(e.do("GET", "/healthz", "", nil), 200)
}

func projectDoc(id, name string) map[string]any {
	return map[string]any{"name": name, "data": map[string]any{"schemaVersion": 1, "id": id, "name": name, "tracks": []any{}}}
}

func TestProjectSync(t *testing.T) {
	e := newEnv(t, 1000)
	alice, _, _ := e.register("alice@example.com")
	bob, _, _ := e.register("bob@example.com")
	id := "prj_01JABCDEFGHJKMNP"
	path := "/v1/projects/" + id
	start := time.Now().UTC().Add(-time.Second).Format(time.RFC3339Nano)

	e.expect(e.do("PUT", path, alice, projectDoc(id, "v1")), 428)                                 // If-Match required
	e.expect(e.do("PUT", path, alice, projectDoc("prj_other1234567", "x"), "If-Match", "0"), 400) // id mismatch
	e.expect(e.do("PUT", "/v1/projects/bad", alice, projectDoc("bad", "x"), "If-Match", "0"), 400)

	r := e.expect(e.do("PUT", path, alice, projectDoc(id, "v1"), "If-Match", "0"), 201)
	if r.header.Get("ETag") != `"1"` {
		t.Fatalf("etag %q", r.header.Get("ETag"))
	}
	// Creating again with base 0 conflicts.
	e.expect(e.do("PUT", path, alice, projectDoc(id, "dup"), "If-Match", "0"), 409)

	r = e.expect(e.do("PUT", path, alice, projectDoc(id, "v2"), "If-Match", `"1"`), 200)
	if r.body["version"] != float64(2) {
		t.Fatalf("version: %s", r.raw)
	}
	// Stale write â†’ 409 with the server copy.
	r = e.expect(e.do("PUT", path, alice, projectDoc(id, "stale"), "If-Match", "1"), 409)
	if str(r.body, "error", "code") != "version_conflict" || str(r.body, "server", "name") != "v2" {
		t.Fatalf("conflict body: %s", r.raw)
	}

	g := e.expect(e.do("GET", path, alice, nil), 200)
	if str(g.body, "data", "name") != "v2" || g.header.Get("ETag") != `"2"` {
		t.Fatalf("get: %s", g.raw)
	}

	// Other users cannot see or overwrite it.
	e.expect(e.do("GET", path, bob, nil), 404)
	e.expect(e.do("PUT", path, bob, projectDoc(id, "hijack"), "If-Match", "0"), 404)
	e.expect(e.do("PUT", path, bob, projectDoc(id, "hijack"), "If-Match", "2"), 404)
	e.expect(e.do("DELETE", path, bob, nil), 404)

	// Delta listing.
	l := e.expect(e.do("GET", "/v1/projects?updated_since="+start, alice, nil), 200)
	if items := l.body["items"].([]any); len(items) != 1 {
		t.Fatalf("list: %s", l.raw)
	}
	l = e.expect(e.do("GET", "/v1/projects?updated_since="+time.Now().UTC().Add(time.Hour).Format(time.RFC3339), alice, nil), 200)
	if items := l.body["items"].([]any); len(items) != 0 {
		t.Fatalf("future list: %s", l.raw)
	}
	e.expect(e.do("GET", "/v1/projects?updated_since=yesterday", alice, nil), 400)
	if items := e.expect(e.do("GET", "/v1/projects", bob, nil), 200).body["items"].([]any); len(items) != 0 {
		t.Fatal("bob must not see alice's projects")
	}

	// Soft delete produces a tombstone visible to sync and blocks further writes.
	e.expect(e.do("DELETE", path, alice, nil), 204)
	e.expect(e.do("DELETE", path, alice, nil), 204) // idempotent
	l = e.expect(e.do("GET", "/v1/projects?updated_since="+start, alice, nil), 200)
	item := l.body["items"].([]any)[0].(map[string]any)
	if item["deletedAt"] == nil {
		t.Fatalf("tombstone missing: %s", l.raw)
	}
	// A stale write to a deleted project is a project_deleted conflict...
	r = e.expect(e.do("PUT", path, alice, projectDoc(id, "after-delete"), "If-Match", "2"), 409)
	if str(r.body, "error", "code") != "project_deleted" {
		t.Fatalf("expected project_deleted: %s", r.raw)
	}
	// ...and a write based on the tombstone version ("keep mine") restores it.
	r = e.expect(e.do("PUT", path, alice, projectDoc(id, "restored"), "If-Match", fmt.Sprint(item["version"])), 200)
	if r.body["deletedAt"] != nil || str(r.body, "name") != "restored" {
		t.Fatalf("restore: %s", r.raw)
	}

	// History is kept per version.
	var versions int
	_ = e.pool.QueryRow(context.Background(), "SELECT count(*) FROM project_versions WHERE project_id=$1", id).Scan(&versions)
	if versions != 3 {
		t.Fatalf("project_versions = %d, want 3", versions)
	}
}

func TestProjectPagination(t *testing.T) {
	e := newEnv(t, 1000)
	tok, _, _ := e.register("p@example.com")
	for i := 0; i < 3; i++ {
		id := fmt.Sprintf("prj_PAGE%010d", i)
		e.expect(e.do("PUT", "/v1/projects/"+id, tok, projectDoc(id, "p"), "If-Match", "0"), 201)
	}
	r := e.expect(e.do("GET", "/v1/projects?limit=2", tok, nil), 200)
	if len(r.body["items"].([]any)) != 2 || r.body["hasMore"] != true {
		t.Fatalf("page 1: %s", r.raw)
	}
	e.expect(e.do("GET", "/v1/projects?limit=0", tok, nil), 400)
}

func TestAssetsAndMedia(t *testing.T) {
	e := newEnv(t, 1000)
	tok, _, uid := e.register("a@example.com")
	other, _, _ := e.register("b@example.com")
	ctx := context.Background()
	_, err := e.pool.Exec(ctx, `INSERT INTO assets (id, owner_id, type, name, storage_key, is_premium) VALUES
		('lut_official_free', NULL, 'lut', 'Teal Orange', 'official/lut/teal.cube', false),
		('lut_official_pro', NULL, 'lut', 'Film Pro', 'official/lut/film.cube', true)`)
	if err != nil {
		t.Fatal(err)
	}

	e.expect(e.do("GET", "/v1/assets?type=nope", tok, nil), 400)
	e.expect(e.do("POST", "/v1/assets/upload-url", tok, map[string]any{"type": "font", "name": "x", "contentType": "text/plain", "size": 10}), 400)
	e.expect(e.do("POST", "/v1/assets/upload-url", tok, map[string]any{"type": "lut", "name": "x", "contentType": "text/plain", "size": 11 << 20}), 400)
	up := e.expect(e.do("POST", "/v1/assets/upload-url", tok, map[string]any{
		"type": "lut", "name": "My LUT", "contentType": "text/plain", "size": 1024, "meta": map[string]any{"size": 33},
	}), 201)
	myID := str(up.body, "asset", "id")
	if !strings.HasPrefix(myID, "lut_") || str(up.body, "upload", "method") != "PUT" || !strings.Contains(str(up.body, "upload", "url"), uid) {
		t.Fatalf("upload: %s", up.raw)
	}

	list := e.expect(e.do("GET", "/v1/assets?type=lut", tok, nil), 200).body["items"].([]any)
	if len(list) != 3 {
		t.Fatalf("expected 2 official + 1 own, got %d", len(list))
	}
	if l := e.expect(e.do("GET", "/v1/assets?type=lut", other, nil), 200).body["items"].([]any); len(l) != 2 {
		t.Fatalf("other user should only see official, got %d", len(l))
	}

	e.expect(e.do("GET", "/v1/assets/lut_official_free/download-url", tok, nil), 200)
	e.expect(e.do("GET", "/v1/assets/"+myID+"/download-url", tok, nil), 200)
	e.expect(e.do("GET", "/v1/assets/"+myID+"/download-url", other, nil), 404)
	e.expect(e.do("GET", "/v1/assets/lut_official_pro/download-url", tok, nil), 403)

	// Media backup: explicit consent required.
	hash := "sha256:" + strings.Repeat("ab", 32)
	e.expect(e.do("POST", "/v1/media/upload-url", tok, map[string]any{"hash": hash, "size": 100, "contentType": "video/mp4", "userConsent": false}), 400)
	e.expect(e.do("POST", "/v1/media/upload-url", tok, map[string]any{"hash": "md5:x", "size": 100, "contentType": "video/mp4", "userConsent": true}), 400)
	m := e.expect(e.do("POST", "/v1/media/upload-url", tok, map[string]any{"hash": hash, "size": 100, "contentType": "video/mp4", "userConsent": true}), 201)
	backupID := str(m.body, "backup", "id")
	e.expect(e.do("POST", "/v1/media/complete", tok, map[string]any{"backupId": backupID}), 409) // not uploaded yet
	e.expect(e.do("POST", "/v1/media/complete", other, map[string]any{"backupId": backupID}), 404)
	e.store.Put(fmt.Sprintf("users/%s/media/%s", uid, strings.Repeat("ab", 32)), 100)
	c := e.expect(e.do("POST", "/v1/media/complete", tok, map[string]any{"backupId": backupID}), 200)
	if c.body["status"] != "complete" {
		t.Fatalf("complete: %s", c.raw)
	}
}

func (e *env) appleTx(uid string, orig string, expires time.Time) string {
	return e.chain.Sign(map[string]any{
		"originalTransactionId": orig, "transactionId": orig + "-1", "productId": "pro_monthly",
		"bundleId": bundleID, "expiresDate": expires.UnixMilli(), "environment": "Sandbox", "appAccountToken": uid,
	})
}

func TestBillingApple(t *testing.T) {
	e := newEnv(t, 1000)
	tok, _, uid := e.register("a@example.com")
	other, _, otherUID := e.register("b@example.com")

	// Client-asserted Pro is impossible: only verified receipts change /me.
	e.expect(e.do("POST", "/v1/billing/verify", tok, map[string]any{"platform": "apple", "productId": "pro_monthly", "signedTransaction": "fake.jws.value"}), 402)
	e.expect(e.do("POST", "/v1/billing/verify", tok, map[string]any{"platform": "apple", "productId": "pro_yearly", "signedTransaction": e.appleTx(uid, "1000", time.Now().Add(time.Hour))}), 402)
	e.expect(e.do("POST", "/v1/billing/verify", tok, map[string]any{"platform": "apple", "productId": "pro_monthly", "signedTransaction": e.appleTx(otherUID, "1000", time.Now().Add(time.Hour))}), 402)

	r := e.expect(e.do("POST", "/v1/billing/verify", tok, map[string]any{"platform": "apple", "productId": "pro_monthly", "signedTransaction": e.appleTx(uid, "1000", time.Now().Add(time.Hour))}), 200)
	if r.body["pro"] != true {
		t.Fatalf("verify: %s", r.raw)
	}
	if me := e.expect(e.do("GET", "/v1/me", tok, nil), 200); me.body["pro"] != true {
		t.Fatal("me.pro should be true after verification")
	}
	e.expect(e.do("GET", "/v1/assets/lut_none/download-url", tok, nil), 404)

	// Same original transaction cannot be claimed by another account.
	e.expect(e.do("POST", "/v1/billing/verify", other, map[string]any{"platform": "apple", "productId": "pro_monthly", "signedTransaction": e.appleTx("", "1000", time.Now().Add(time.Hour))}), 409)

	// Refund notification revokes Pro.
	note := e.chain.Sign(map[string]any{"notificationType": "REFUND", "data": map[string]any{
		"bundleId": bundleID, "environment": "Sandbox", "signedTransactionInfo": e.appleTx(uid, "1000", time.Now().Add(time.Hour)),
	}})
	e.expect(e.do("POST", "/v1/webhooks/apple", "", map[string]any{"signedPayload": note}), 204)
	if me := e.expect(e.do("GET", "/v1/me", tok, nil), 200); me.body["pro"] != false {
		t.Fatal("pro should be revoked after REFUND")
	}
	e.expect(e.do("POST", "/v1/webhooks/apple", "", map[string]any{"signedPayload": "x.y.z"}), 400)

	// Expired transaction does not grant Pro.
	e.expect(e.do("POST", "/v1/billing/verify", tok, map[string]any{"platform": "apple", "productId": "pro_monthly", "signedTransaction": e.appleTx(uid, "2000", time.Now().Add(-time.Hour))}), 200)
	if me := e.expect(e.do("GET", "/v1/me", tok, nil), 200); me.body["pro"] != false {
		t.Fatal("expired purchase must not grant pro")
	}
}

func googleSub(state, product, ext string, expiry time.Time) billing.GoogleSubscription {
	s := billing.GoogleSubscription{SubscriptionState: state, AcknowledgementState: "ACKNOWLEDGEMENT_STATE_PENDING"}
	s.LineItems = append(s.LineItems, struct {
		ProductID  string `json:"productId"`
		ExpiryTime string `json:"expiryTime"`
	}{product, expiry.UTC().Format(time.RFC3339)})
	s.ExternalAccountIdentifiers.ObfuscatedExternalAccountID = ext
	return s
}

func TestBillingGoogle(t *testing.T) {
	e := newEnv(t, 1000)
	tok, _, uid := e.register("a@example.com")
	e.play.subs["tok-1"] = googleSub("SUBSCRIPTION_STATE_ACTIVE", "pro_monthly", uid, time.Now().Add(24*time.Hour))

	e.expect(e.do("POST", "/v1/billing/verify", tok, map[string]any{"platform": "google", "productId": "pro_monthly", "purchaseToken": "unknown"}), 402)
	r := e.expect(e.do("POST", "/v1/billing/verify", tok, map[string]any{"platform": "google", "productId": "pro_monthly", "purchaseToken": "tok-1"}), 200)
	if r.body["pro"] != true || len(e.play.acked) != 1 {
		t.Fatalf("google verify: %s acked=%v", r.raw, e.play.acked)
	}

	push := func(bearer string) resp {
		data, _ := json.Marshal(map[string]any{"packageName": bundleID, "subscriptionNotification": map[string]any{
			"notificationType": 13, "purchaseToken": "tok-1", "subscriptionId": "pro_monthly"}})
		return e.do("POST", "/v1/webhooks/google", bearer, map[string]any{
			"message": map[string]any{"data": base64.StdEncoding.EncodeToString(data), "messageId": "1"}, "subscription": "s"})
	}
	e.expect(push("forged"), 401)

	// Store now says EXPIRED; the webhook re-fetches state and removes Pro.
	e.play.subs["tok-1"] = googleSub("SUBSCRIPTION_STATE_EXPIRED", "pro_monthly", uid, time.Now().Add(-time.Hour))
	e.expect(push("pubsub-ok"), 204)
	if me := e.expect(e.do("GET", "/v1/me", tok, nil), 200); me.body["pro"] != false {
		t.Fatal("pro should be gone after EXPIRED notification")
	}
}
