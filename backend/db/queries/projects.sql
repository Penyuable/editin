-- name: ListProjectsUpdatedSince :many
SELECT id, name, version, thumbnail_key, created_at, updated_at, deleted_at
FROM projects
WHERE user_id = $1 AND updated_at > sqlc.arg(updated_since)::timestamptz
ORDER BY updated_at ASC, id ASC
LIMIT sqlc.arg(row_limit)::int;

-- name: GetProject :one
SELECT * FROM projects WHERE id = $1 AND user_id = $2;

-- name: GetProjectOwner :one
SELECT user_id FROM projects WHERE id = $1;

-- name: InsertProject :one
INSERT INTO projects (id, user_id, name, version, data, thumbnail_key)
VALUES ($1, $2, $3, 1, $4, $5)
ON CONFLICT (id) DO NOTHING
RETURNING *;

-- name: UpdateProjectIfVersion :one
-- A write based on the current version also restores a soft-deleted project: the client only
-- sends it after the user explicitly chose "keep mine" on a project_deleted conflict.
UPDATE projects
SET name = $3, data = $4, thumbnail_key = $5, version = version + 1, updated_at = now(), deleted_at = NULL
WHERE id = $1 AND user_id = $2 AND version = sqlc.arg(expected_version)
RETURNING *;

-- name: InsertProjectVersion :exec
INSERT INTO project_versions (project_id, version, data) VALUES ($1, $2, $3);

-- name: SoftDeleteProject :one
UPDATE projects
SET deleted_at = now(), updated_at = now(), version = version + 1
WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL
RETURNING *;
