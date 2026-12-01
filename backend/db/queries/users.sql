-- name: CreateUser :one
INSERT INTO users (email, name, auth_provider, provider_subject, password_hash)
VALUES ($1, $2, $3, $4, $5)
RETURNING *;

-- name: GetUserByID :one
SELECT * FROM users WHERE id = $1;

-- name: GetUserByEmail :one
SELECT * FROM users WHERE lower(email) = lower(sqlc.arg(email)::text);

-- name: GetUserByProviderSubject :one
SELECT * FROM users WHERE auth_provider = $1 AND provider_subject = $2;

-- name: CreateSession :one
INSERT INTO sessions (user_id, refresh_token_hash, device_id, expires_at)
VALUES ($1, $2, $3, $4)
RETURNING *;

-- name: GetActiveSessionByHash :one
SELECT * FROM sessions
WHERE refresh_token_hash = $1 AND revoked_at IS NULL AND expires_at > now();

-- name: RevokeSession :execrows
UPDATE sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL;

-- name: RevokeSessionByHash :exec
UPDATE sessions SET revoked_at = now() WHERE refresh_token_hash = $1 AND revoked_at IS NULL;

-- name: RevokeAllUserSessions :exec
UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL;

-- name: DeleteUser :execrows
-- Account deletion requested by the user (store policy / UU PDP). Cascades to all user data.
DELETE FROM users WHERE id = $1;

-- name: GetSessionByHashAnyState :one
SELECT * FROM sessions WHERE refresh_token_hash = $1;
