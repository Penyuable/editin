// Package project implements project JSON sync with optimistic concurrency (If-Match / 409).
package project

import (
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"klipr/backend/internal/db/dbq"
	"klipr/backend/internal/httpx"
)

var idPattern = regexp.MustCompile(`^prj_[0-9A-Za-z]{10,40}$`)

// Handler serves /v1/projects.
type Handler struct {
	pool *pgxpool.Pool
	q    *dbq.Queries
}

// NewHandler creates the project handler.
func NewHandler(pool *pgxpool.Pool) *Handler { return &Handler{pool: pool, q: dbq.New(pool)} }

// Summary is a project without its document.
type Summary struct {
	ID           string     `json:"id"`
	Name         string     `json:"name"`
	Version      int64      `json:"version"`
	ThumbnailKey *string    `json:"thumbnailKey"`
	CreatedAt    time.Time  `json:"createdAt"`
	UpdatedAt    time.Time  `json:"updatedAt"`
	DeletedAt    *time.Time `json:"deletedAt"`
}

// Project is a project including its JSON document.
type Project struct {
	Summary
	Data json.RawMessage `json:"data"`
}

func toProject(p dbq.Project) Project {
	return Project{
		Summary: Summary{ID: p.ID, Name: p.Name, Version: p.Version, ThumbnailKey: p.ThumbnailKey,
			CreatedAt: p.CreatedAt, UpdatedAt: p.UpdatedAt, DeletedAt: p.DeletedAt},
		Data: p.Data,
	}
}

// List handles GET /v1/projects?updated_since=&limit=.
func (h *Handler) List(w http.ResponseWriter, r *http.Request) {
	uid, _ := httpx.UserID(r.Context())
	since := time.Unix(0, 0).UTC()
	if s := r.URL.Query().Get("updated_since"); s != "" {
		t, err := time.Parse(time.RFC3339Nano, s)
		if err != nil {
			httpx.Error(w, http.StatusBadRequest, "invalid_input", "updated_since must be RFC 3339")
			return
		}
		since = t
	}
	limit := 200
	if s := r.URL.Query().Get("limit"); s != "" {
		n, err := strconv.Atoi(s)
		if err != nil || n < 1 || n > 500 {
			httpx.Error(w, http.StatusBadRequest, "invalid_input", "limit must be 1-500")
			return
		}
		limit = n
	}
	rows, err := h.q.ListProjectsUpdatedSince(r.Context(), dbq.ListProjectsUpdatedSinceParams{
		UserID: uid, UpdatedSince: since, RowLimit: int32(limit + 1),
	})
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	hasMore := len(rows) > limit
	if hasMore {
		rows = rows[:limit]
	}
	items := make([]Summary, 0, len(rows))
	for _, p := range rows {
		items = append(items, Summary{ID: p.ID, Name: p.Name, Version: p.Version, ThumbnailKey: p.ThumbnailKey,
			CreatedAt: p.CreatedAt, UpdatedAt: p.UpdatedAt, DeletedAt: p.DeletedAt})
	}
	httpx.JSON(w, http.StatusOK, map[string]any{"items": items, "hasMore": hasMore})
}

// Get handles GET /v1/projects/{id}.
func (h *Handler) Get(w http.ResponseWriter, r *http.Request) {
	uid, _ := httpx.UserID(r.Context())
	id := chi.URLParam(r, "id")
	p, err := h.q.GetProject(r.Context(), dbq.GetProjectParams{ID: id, UserID: uid})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpx.Error(w, http.StatusNotFound, "not_found", "project not found")
			return
		}
		httpx.Internal(w, r, err)
		return
	}
	w.Header().Set("ETag", etag(p.Version))
	httpx.JSON(w, http.StatusOK, toProject(p))
}

type writeRequest struct {
	Name         string          `json:"name"`
	ThumbnailKey *string         `json:"thumbnailKey"`
	Data         json.RawMessage `json:"data"`
}

// Put handles PUT /v1/projects/{id} with If-Match: "<base version>" ("0" to create).
func (h *Handler) Put(w http.ResponseWriter, r *http.Request) {
	uid, _ := httpx.UserID(r.Context())
	id := chi.URLParam(r, "id")
	if !idPattern.MatchString(id) {
		httpx.Error(w, http.StatusBadRequest, "invalid_input", "invalid project id")
		return
	}
	ifMatch := strings.Trim(strings.TrimSpace(r.Header.Get("If-Match")), `"`)
	if ifMatch == "" {
		httpx.Error(w, http.StatusPreconditionRequired, "if_match_required", "If-Match header with the base version is required")
		return
	}
	base, err := strconv.ParseInt(ifMatch, 10, 64)
	if err != nil || base < 0 {
		httpx.Error(w, http.StatusBadRequest, "invalid_input", "If-Match must be a non-negative integer version")
		return
	}
	var req writeRequest
	if !httpx.Decode(w, r, &req) {
		return
	}
	if err := validateDocument(id, req); err != nil {
		httpx.Error(w, http.StatusBadRequest, "invalid_input", err.Error())
		return
	}

	var saved dbq.Project
	status := http.StatusOK
	var conflict *dbq.Project
	err = pgx.BeginFunc(r.Context(), h.pool, func(tx pgx.Tx) error {
		q := h.q.WithTx(tx)
		if base == 0 {
			p, err := q.InsertProject(r.Context(), dbq.InsertProjectParams{
				ID: id, UserID: uid, Name: req.Name, Data: req.Data, ThumbnailKey: req.ThumbnailKey,
			})
			switch {
			case err == nil:
				saved, status = p, http.StatusCreated
			case errors.Is(err, pgx.ErrNoRows):
				// Already exists: the client is behind.
				return h.loadConflict(r, q, id, uid, &conflict)
			default:
				return err
			}
		} else {
			p, err := q.UpdateProjectIfVersion(r.Context(), dbq.UpdateProjectIfVersionParams{
				ID: id, UserID: uid, Name: req.Name, Data: req.Data, ThumbnailKey: req.ThumbnailKey, ExpectedVersion: base,
			})
			switch {
			case err == nil:
				saved = p
			case errors.Is(err, pgx.ErrNoRows):
				return h.loadConflict(r, q, id, uid, &conflict)
			default:
				return err
			}
		}
		return q.InsertProjectVersion(r.Context(), dbq.InsertProjectVersionParams{
			ProjectID: saved.ID, Version: saved.Version, Data: saved.Data,
		})
	})
	switch {
	case errors.Is(err, errNotFound):
		httpx.Error(w, http.StatusNotFound, "not_found", "project not found")
	case errors.Is(err, errConflict):
		code, msg := "version_conflict", "server has a newer version"
		if conflict.DeletedAt != nil {
			code, msg = "project_deleted", "project was deleted on another device"
		}
		w.Header().Set("ETag", etag(conflict.Version))
		httpx.JSON(w, http.StatusConflict, map[string]any{
			"error":  httpx.ErrorDetail{Code: code, Message: msg},
			"server": toProject(*conflict),
		})
	case err != nil:
		httpx.Internal(w, r, err)
	default:
		w.Header().Set("ETag", etag(saved.Version))
		httpx.JSON(w, status, toProject(saved))
	}
}

var (
	errConflict = errors.New("conflict")
	errNotFound = errors.New("not found")
)

// loadConflict distinguishes "someone else's id" (404, no information leak) from a stale version (409).
func (h *Handler) loadConflict(r *http.Request, q *dbq.Queries, id string, uid [16]byte, out **dbq.Project) error {
	p, err := q.GetProject(r.Context(), dbq.GetProjectParams{ID: id, UserID: uid})
	if errors.Is(err, pgx.ErrNoRows) {
		return errNotFound
	}
	if err != nil {
		return err
	}
	*out = &p
	return errConflict
}

// Delete handles DELETE /v1/projects/{id} (soft delete; the tombstone syncs to other devices).
func (h *Handler) Delete(w http.ResponseWriter, r *http.Request) {
	uid, _ := httpx.UserID(r.Context())
	id := chi.URLParam(r, "id")
	_, err := h.q.SoftDeleteProject(r.Context(), dbq.SoftDeleteProjectParams{ID: id, UserID: uid})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			// Already deleted is still a success; unknown/foreign ids are 404.
			if p, gerr := h.q.GetProject(r.Context(), dbq.GetProjectParams{ID: id, UserID: uid}); gerr == nil && p.DeletedAt != nil {
				w.WriteHeader(http.StatusNoContent)
				return
			}
			httpx.Error(w, http.StatusNotFound, "not_found", "project not found")
			return
		}
		httpx.Internal(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func etag(v int64) string { return `"` + strconv.FormatInt(v, 10) + `"` }

func validateDocument(id string, req writeRequest) error {
	if len(req.Name) > 200 {
		return errors.New("name too long")
	}
	if len(req.Data) == 0 {
		return errors.New("data is required")
	}
	var head struct {
		SchemaVersion *int   `json:"schemaVersion"`
		ID            string `json:"id"`
	}
	if err := json.Unmarshal(req.Data, &head); err != nil {
		return errors.New("data must be a JSON object")
	}
	if head.SchemaVersion == nil || *head.SchemaVersion < 1 {
		return errors.New("data.schemaVersion must be >= 1")
	}
	if head.ID != id {
		return errors.New("data.id must match the path id")
	}
	return nil
}
