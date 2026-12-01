-- name: ListAssets :many
-- Official assets (owner_id IS NULL) plus the caller's own assets.
SELECT * FROM assets
WHERE type = $1
  AND deleted_at IS NULL
  AND (owner_id IS NULL OR owner_id = sqlc.arg(user_id)::uuid)
ORDER BY owner_id NULLS FIRST, name ASC;

-- name: GetAssetForUser :one
SELECT * FROM assets
WHERE id = $1 AND deleted_at IS NULL AND (owner_id IS NULL OR owner_id = sqlc.arg(user_id)::uuid);

-- name: CreateUserAsset :one
INSERT INTO assets (id, owner_id, type, name, storage_key, meta, is_premium)
VALUES ($1, $2, $3, $4, $5, $6, false)
RETURNING *;

-- name: CreateMediaBackup :one
INSERT INTO media_backups (user_id, hash, storage_key, size, status)
VALUES ($1, $2, $3, $4, 'pending')
ON CONFLICT (user_id, hash) DO UPDATE SET updated_at = now()
RETURNING *;

-- name: GetMediaBackup :one
SELECT * FROM media_backups WHERE id = $1 AND user_id = $2;

-- name: SetMediaBackupStatus :one
UPDATE media_backups SET status = $3, updated_at = now()
WHERE id = $1 AND user_id = $2
RETURNING *;
