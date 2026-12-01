-- +goose Up
-- Initial schema (PRD section 7). Additive only; destructive changes need explicit approval (WARN-08).
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE users (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    email            text,
    name             text NOT NULL DEFAULT '',
    auth_provider    text NOT NULL CHECK (auth_provider IN ('email', 'google', 'apple')),
    provider_subject text,
    password_hash    text,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now()
);
-- Email is unique case-insensitively among accounts that have one.
CREATE UNIQUE INDEX users_email_key ON users (lower(email)) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX users_provider_subject_key ON users (auth_provider, provider_subject)
    WHERE provider_subject IS NOT NULL;

CREATE TABLE sessions (
    id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id            uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    refresh_token_hash bytea NOT NULL UNIQUE,
    device_id          text NOT NULL DEFAULT '',
    expires_at         timestamptz NOT NULL,
    revoked_at         timestamptz,
    created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user_id_idx ON sessions (user_id);

CREATE TABLE projects (
    id            text PRIMARY KEY,
    user_id       uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    name          text NOT NULL DEFAULT '',
    version       bigint NOT NULL CHECK (version > 0),
    data          jsonb NOT NULL,
    thumbnail_key text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    deleted_at    timestamptz
);
CREATE INDEX projects_user_updated_idx ON projects (user_id, updated_at);

CREATE TABLE project_versions (
    project_id text NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    version    bigint NOT NULL,
    data       jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, version)
);

CREATE TABLE assets (
    id          text PRIMARY KEY,
    owner_id    uuid REFERENCES users (id) ON DELETE CASCADE, -- NULL = official asset
    type        text NOT NULL CHECK (type IN ('lut', 'preset', 'font', 'template', 'sticker')),
    name        text NOT NULL DEFAULT '',
    storage_key text NOT NULL,
    meta        jsonb NOT NULL DEFAULT '{}'::jsonb,
    is_premium  boolean NOT NULL DEFAULT false,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    deleted_at  timestamptz
);
CREATE INDEX assets_owner_type_idx ON assets (owner_id, type);

CREATE TABLE media_backups (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    hash        text NOT NULL,
    storage_key text NOT NULL,
    size        bigint NOT NULL CHECK (size >= 0),
    status      text NOT NULL CHECK (status IN ('pending', 'complete', 'failed')),
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, hash)
);

CREATE TABLE subscriptions (
    user_id                 uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    platform                text NOT NULL CHECK (platform IN ('google', 'apple')),
    product_id              text NOT NULL,
    status                  text NOT NULL CHECK (status IN ('active', 'grace', 'expired', 'revoked', 'paused')),
    expires_at              timestamptz,
    original_transaction_id text NOT NULL,
    updated_at              timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (platform, original_transaction_id)
);
CREATE INDEX subscriptions_user_idx ON subscriptions (user_id);

-- +goose Down
-- Intentionally not destructive: rolling back the initial schema must be done manually (WARN-08).
SELECT 1;
