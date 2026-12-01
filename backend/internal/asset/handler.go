// Package asset serves the LUT / preset / font / template catalog, user uploads via presigned
// URLs, and opt-in media backup (never without explicit consent, WARN-05).
package asset

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"klipr/backend/internal/db/dbq"
	"klipr/backend/internal/httpx"
	"klipr/backend/internal/platform/storage"
)

// Handler serves /v1/assets and /v1/media.
type Handler struct {
	q          *dbq.Queries
	store      storage.Store
	presignTTL time.Duration
}

// NewHandler creates the asset handler.
func NewHandler(pool *pgxpool.Pool, store storage.Store, presignTTL time.Duration) *Handler {
	return &Handler{q: dbq.New(pool), store: store, presignTTL: presignTTL}
}

var assetTypes = map[string]bool{"lut": true, "preset": true, "font": true, "template": true, "sticker": true}

// Asset is the API representation of an asset.
type Asset struct {
	ID        string          `json:"id"`
	Type      string          `json:"type"`
	Name      string          `json:"name"`
	Official  bool            `json:"official"`
	IsPremium bool            `json:"isPremium"`
	Meta      json.RawMessage `json:"meta"`
	UpdatedAt time.Time       `json:"updatedAt"`
}

func toAsset(a dbq.Asset) Asset {
	meta := json.RawMessage(a.Meta)
	if len(meta) == 0 {
		meta = json.RawMessage("{}")
	}
	return Asset{ID: a.ID, Type: a.Type, Name: a.Name, Official: !a.OwnerID.Valid, IsPremium: a.IsPremium, Meta: meta, UpdatedAt: a.UpdatedAt}
}

type presigned struct {
	URL       string            `json:"url"`
	Method    string            `json:"method"`
	ExpiresAt time.Time         `json:"expiresAt"`
	Headers   map[string]string `json:"headers,omitempty"`
}

func toPresigned(p storage.Presigned) presigned {
	return presigned{URL: p.URL, Method: p.Method, ExpiresAt: p.ExpiresAt, Headers: p.Headers}
}

// List handles GET /v1/assets?type=.
func (h *Handler) List(w http.ResponseWriter, r *http.Request) {
	uid, _ := httpx.UserID(r.Context())
	t := r.URL.Query().Get("type")
	if !assetTypes[t] {
		httpx.Error(w, http.StatusBadRequest, "invalid_input", "type must be one of lut, preset, font, template, sticker")
		return
	}
	rows, err := h.q.ListAssets(r.Context(), dbq.ListAssetsParams{Type: t, UserID: uid})
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	items := make([]Asset, 0, len(rows))
	for _, a := range rows {
		items = append(items, toAsset(a))
	}
	httpx.JSON(w, http.StatusOK, map[string]any{"items": items})
}

var uploadContentTypes = map[string]bool{"text/plain": true, "application/json": true, "application/octet-stream": true}

// CreateUploadURL handles POST /v1/assets/upload-url (user-owned LUT / preset).
func (h *Handler) CreateUploadURL(w http.ResponseWriter, r *http.Request) {
	uid, _ := httpx.UserID(r.Context())
	var req struct {
		Type        string          `json:"type"`
		Name        string          `json:"name"`
		ContentType string          `json:"contentType"`
		Size        int64           `json:"size"`
		Meta        json.RawMessage `json:"meta"`
	}
	if !httpx.Decode(w, r, &req) {
		return
	}
	name := strings.TrimSpace(req.Name)
	switch {
	case req.Type != "lut" && req.Type != "preset":
		httpx.Error(w, http.StatusBadRequest, "invalid_input", "only lut and preset can be uploaded")
		return
	case name == "" || utf8.RuneCountInString(name) > 100:
		httpx.Error(w, http.StatusBadRequest, "invalid_input", "name must be 1-100 characters")
		return
	case !uploadContentTypes[req.ContentType]:
		httpx.Error(w, http.StatusBadRequest, "invalid_input", "unsupported contentType")
		return
	case req.Size < 1 || req.Size > 10<<20:
		httpx.Error(w, http.StatusBadRequest, "invalid_input", "size must be 1 byte - 10 MiB")
		return
	}
	meta := req.Meta
	if len(meta) == 0 {
		meta = json.RawMessage("{}")
	} else if meta[0] != '{' {
		httpx.Error(w, http.StatusBadRequest, "invalid_input", "meta must be an object")
		return
	}
	id := req.Type + "_" + randomID()
	key := fmt.Sprintf("users/%s/assets/%s", uid, id)
	a, err := h.q.CreateUserAsset(r.Context(), dbq.CreateUserAssetParams{
		ID: id, OwnerID: uuid.NullUUID{UUID: uid, Valid: true}, Type: req.Type, Name: name, StorageKey: key, Meta: meta,
	})
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	p, err := h.store.PresignPut(r.Context(), key, req.ContentType, h.presignTTL)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	httpx.JSON(w, http.StatusCreated, map[string]any{"asset": toAsset(a), "upload": toPresigned(p)})
}

// DownloadURL handles GET /v1/assets/{id}/download-url.
func (h *Handler) DownloadURL(isPro func(r *http.Request, uid uuid.UUID) (bool, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		uid, _ := httpx.UserID(r.Context())
		a, err := h.q.GetAssetForUser(r.Context(), dbq.GetAssetForUserParams{ID: chi.URLParam(r, "id"), UserID: uid})
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				httpx.Error(w, http.StatusNotFound, "not_found", "asset not found")
				return
			}
			httpx.Internal(w, r, err)
			return
		}
		if a.IsPremium {
			pro, err := isPro(r, uid)
			if err != nil {
				httpx.Internal(w, r, err)
				return
			}
			if !pro {
				httpx.Error(w, http.StatusForbidden, "pro_required", "this asset requires Pro")
				return
			}
		}
		p, err := h.store.PresignGet(r.Context(), a.StorageKey, h.presignTTL)
		if err != nil {
			httpx.Internal(w, r, err)
			return
		}
		httpx.JSON(w, http.StatusOK, toPresigned(p))
	}
}

var (
	hashPattern  = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
	mediaCTRegex = regexp.MustCompile(`^(video|image|audio)/[a-z0-9.+-]+$`)
)

type mediaBackup struct {
	ID     uuid.UUID `json:"id"`
	Hash   string    `json:"hash"`
	Size   int64     `json:"size"`
	Status string    `json:"status"`
}

func toBackup(m dbq.MediaBackup) mediaBackup {
	return mediaBackup{ID: m.ID, Hash: m.Hash, Size: m.Size, Status: m.Status}
}

// MediaUploadURL handles POST /v1/media/upload-url. Requires userConsent=true (WARN-05).
func (h *Handler) MediaUploadURL(w http.ResponseWriter, r *http.Request) {
	uid, _ := httpx.UserID(r.Context())
	var req struct {
		Hash        string `json:"hash"`
		Size        int64  `json:"size"`
		ContentType string `json:"contentType"`
		UserConsent bool   `json:"userConsent"`
	}
	if !httpx.Decode(w, r, &req) {
		return
	}
	switch {
	case !req.UserConsent:
		httpx.Error(w, http.StatusBadRequest, "consent_required", "media backup requires explicit user consent")
		return
	case !hashPattern.MatchString(req.Hash):
		httpx.Error(w, http.StatusBadRequest, "invalid_input", "hash must be sha256:<64 hex>")
		return
	case req.Size < 1 || req.Size > 5<<30:
		httpx.Error(w, http.StatusBadRequest, "invalid_input", "size must be 1 byte - 5 GiB")
		return
	case !mediaCTRegex.MatchString(req.ContentType):
		httpx.Error(w, http.StatusBadRequest, "invalid_input", "contentType must be video/*, image/* or audio/*")
		return
	}
	key := fmt.Sprintf("users/%s/media/%s", uid, strings.TrimPrefix(req.Hash, "sha256:"))
	m, err := h.q.CreateMediaBackup(r.Context(), dbq.CreateMediaBackupParams{UserID: uid, Hash: req.Hash, StorageKey: key, Size: req.Size})
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	p, err := h.store.PresignPut(r.Context(), key, req.ContentType, h.presignTTL)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	httpx.JSON(w, http.StatusCreated, map[string]any{"backup": toBackup(m), "upload": toPresigned(p)})
}

// MediaComplete handles POST /v1/media/complete: verifies the object exists with the declared size.
func (h *Handler) MediaComplete(w http.ResponseWriter, r *http.Request) {
	uid, _ := httpx.UserID(r.Context())
	var req struct {
		BackupID uuid.UUID `json:"backupId"`
	}
	if !httpx.Decode(w, r, &req) {
		return
	}
	m, err := h.q.GetMediaBackup(r.Context(), dbq.GetMediaBackupParams{ID: req.BackupID, UserID: uid})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpx.Error(w, http.StatusNotFound, "not_found", "backup not found")
			return
		}
		httpx.Internal(w, r, err)
		return
	}
	size, err := h.store.Stat(r.Context(), m.StorageKey)
	if errors.Is(err, storage.ErrNotFound) {
		httpx.Error(w, http.StatusConflict, "upload_missing", "object not found in storage; upload first")
		return
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	status := "complete"
	if size != m.Size {
		status = "failed"
	}
	m, err = h.q.SetMediaBackupStatus(r.Context(), dbq.SetMediaBackupStatusParams{ID: m.ID, UserID: uid, Status: status})
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	if status == "failed" {
		httpx.Error(w, http.StatusConflict, "size_mismatch", "uploaded object size does not match")
		return
	}
	httpx.JSON(w, http.StatusOK, toBackup(m))
}

func randomID() string {
	const alphabet = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
	b := make([]byte, 20)
	_, _ = rand.Read(b)
	for i := range b {
		b[i] = alphabet[int(b[i])%len(alphabet)]
	}
	return string(b)
}
