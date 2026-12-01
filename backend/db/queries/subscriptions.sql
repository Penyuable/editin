-- name: UpsertSubscription :one
INSERT INTO subscriptions (user_id, platform, product_id, status, expires_at, original_transaction_id)
VALUES ($1, $2, $3, $4, $5, $6)
ON CONFLICT (platform, original_transaction_id) DO UPDATE
SET product_id = EXCLUDED.product_id,
    status = EXCLUDED.status,
    expires_at = EXCLUDED.expires_at,
    updated_at = now()
RETURNING *;

-- name: GetSubscriptionByTransaction :one
SELECT * FROM subscriptions WHERE platform = $1 AND original_transaction_id = $2;

-- name: UpdateSubscriptionStatus :one
UPDATE subscriptions
SET status = $3, expires_at = $4, product_id = $5, updated_at = now()
WHERE platform = $1 AND original_transaction_id = $2
RETURNING *;

-- name: HasActiveEntitlement :one
SELECT EXISTS (
    SELECT 1 FROM subscriptions
    WHERE user_id = $1
      AND status IN ('active', 'grace')
      AND (expires_at IS NULL OR expires_at > now())
)::boolean AS pro;
