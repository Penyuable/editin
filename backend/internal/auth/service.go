// Package auth implements registration, login (email, Google, Apple), JWT access tokens
// and rotating, revocable refresh tokens stored as hashes.
package auth

import (
	"context"
	"errors"
	"fmt"
	"net/mail"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"klipr/backend/internal/db/dbq"
)

// Domain errors mapped to HTTP status codes by the handler.
var (
	ErrInvalidInput   = errors.New("invalid input")
	ErrEmailTaken     = errors.New("email already registered")
	ErrBadCredentials = errors.New("invalid email or password")
	ErrInvalidRefresh = errors.New("invalid refresh token")
	ErrAccountExists  = errors.New("an account with this email exists; sign in with the original method")
)

// Session is the token pair returned to clients.
type Session struct {
	AccessToken      string
	AccessExpiresAt  time.Time
	RefreshToken     string
	RefreshExpiresAt time.Time
	User             dbq.User
}

// Service holds auth business logic.
type Service struct {
	pool       *pgxpool.Pool
	q          *dbq.Queries
	tokens     *Tokens
	refreshTTL time.Duration
	google     IDTokenVerifier
	apple      IDTokenVerifier
}

// NewService creates the auth service.
func NewService(pool *pgxpool.Pool, tokens *Tokens, refreshTTL time.Duration, google, apple IDTokenVerifier) *Service {
	return &Service{pool: pool, q: dbq.New(pool), tokens: tokens, refreshTTL: refreshTTL, google: google, apple: apple}
}

// Tokens exposes the access-token verifier for middleware.
func (s *Service) Tokens() *Tokens { return s.tokens }

func normalizeEmail(e string) (string, error) {
	e = strings.TrimSpace(e)
	addr, err := mail.ParseAddress(e)
	if err != nil || addr.Address != e || len(e) > 254 {
		return "", fmt.Errorf("%w: email", ErrInvalidInput)
	}
	return strings.ToLower(e), nil
}

func validDeviceID(d string) string {
	if utf8.RuneCountInString(d) > 128 {
		return string([]rune(d)[:128])
	}
	return d
}

// Register creates an email/password account.
func (s *Service) Register(ctx context.Context, email, password, name, deviceID string) (Session, error) {
	email, err := normalizeEmail(email)
	if err != nil {
		return Session{}, err
	}
	if n := utf8.RuneCountInString(password); n < 8 || n > 128 {
		return Session{}, fmt.Errorf("%w: password must be 8-128 characters", ErrInvalidInput)
	}
	if utf8.RuneCountInString(name) > 100 {
		return Session{}, fmt.Errorf("%w: name too long", ErrInvalidInput)
	}
	hash, err := HashPassword(password)
	if err != nil {
		return Session{}, err
	}
	u, err := s.q.CreateUser(ctx, dbq.CreateUserParams{
		Email: &email, Name: strings.TrimSpace(name), AuthProvider: "email", PasswordHash: &hash,
	})
	if err != nil {
		if isUniqueViolation(err) {
			return Session{}, ErrEmailTaken
		}
		return Session{}, err
	}
	return s.startSession(ctx, s.q, u, deviceID)
}

// Login authenticates with email + password.
func (s *Service) Login(ctx context.Context, email, password, deviceID string) (Session, error) {
	email, err := normalizeEmail(email)
	if err != nil {
		return Session{}, ErrBadCredentials
	}
	u, err := s.q.GetUserByEmail(ctx, email)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			_, _ = VerifyPassword(password, dummyHash)
			return Session{}, ErrBadCredentials
		}
		return Session{}, err
	}
	if u.PasswordHash == nil {
		_, _ = VerifyPassword(password, dummyHash)
		return Session{}, ErrBadCredentials
	}
	ok, err := VerifyPassword(password, *u.PasswordHash)
	if err != nil {
		return Session{}, err
	}
	if !ok {
		return Session{}, ErrBadCredentials
	}
	return s.startSession(ctx, s.q, u, deviceID)
}

// OAuth signs in (or signs up) with a Google or Apple ID token.
// Accounts are never auto-linked by email: that would let a provider-controlled email take over
// an existing password account. The user is told to sign in with the original method instead.
func (s *Service) OAuth(ctx context.Context, provider, idToken, rawNonce, name, deviceID string) (Session, error) {
	var v IDTokenVerifier
	switch provider {
	case "google":
		v = s.google
	case "apple":
		v = s.apple
	default:
		return Session{}, fmt.Errorf("%w: provider", ErrInvalidInput)
	}
	if v == nil {
		return Session{}, fmt.Errorf("%w: provider not configured", ErrIDToken)
	}
	id, err := v.Verify(ctx, idToken, rawNonce)
	if err != nil {
		return Session{}, err
	}
	sub := id.Subject
	u, err := s.q.GetUserByProviderSubject(ctx, dbq.GetUserByProviderSubjectParams{AuthProvider: provider, ProviderSubject: &sub})
	if err == nil {
		return s.startSession(ctx, s.q, u, deviceID)
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return Session{}, err
	}
	var emailPtr *string
	if id.Email != "" && id.EmailVerified {
		e := strings.ToLower(id.Email)
		if _, err := s.q.GetUserByEmail(ctx, e); err == nil {
			return Session{}, ErrAccountExists
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return Session{}, err
		}
		emailPtr = &e
	}
	displayName := strings.TrimSpace(id.Name)
	if displayName == "" {
		displayName = strings.TrimSpace(name)
	}
	if utf8.RuneCountInString(displayName) > 100 {
		displayName = string([]rune(displayName)[:100])
	}
	u, err = s.q.CreateUser(ctx, dbq.CreateUserParams{
		Email: emailPtr, Name: displayName, AuthProvider: provider, ProviderSubject: &sub,
	})
	if err != nil {
		if isUniqueViolation(err) {
			return Session{}, ErrAccountExists
		}
		return Session{}, err
	}
	return s.startSession(ctx, s.q, u, deviceID)
}

// Refresh rotates a refresh token. Presenting an already-rotated (revoked) token is treated as
// theft: every session of that user is revoked.
func (s *Service) Refresh(ctx context.Context, refreshToken string) (Session, error) {
	hash := HashRefreshToken(refreshToken)
	var out Session
	var reusedBy uuid.UUID
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := s.q.WithTx(tx)
		sess, err := q.GetSessionByHashAnyState(ctx, hash)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrInvalidRefresh
			}
			return err
		}
		if sess.RevokedAt != nil {
			reusedBy = sess.UserID
			return errReuse
		}
		if !sess.ExpiresAt.After(time.Now()) {
			return ErrInvalidRefresh
		}
		n, err := q.RevokeSession(ctx, sess.ID)
		if err != nil {
			return err
		}
		if n == 0 { // lost a race with a concurrent refresh using the same token
			return ErrInvalidRefresh
		}
		u, err := q.GetUserByID(ctx, sess.UserID)
		if err != nil {
			return err
		}
		out, err = s.startSession(ctx, q, u, sess.DeviceID)
		return err
	})
	if errors.Is(err, errReuse) {
		// Done outside the (rolled back) transaction so the revocation is committed.
		if rerr := s.q.RevokeAllUserSessions(ctx, reusedBy); rerr != nil {
			return Session{}, rerr
		}
		return Session{}, ErrInvalidRefresh
	}
	return out, err
}

var errReuse = errors.New("refresh token reuse")

// Logout revokes the session of a refresh token. Unknown tokens are ignored (idempotent).
func (s *Service) Logout(ctx context.Context, refreshToken string) error {
	return s.q.RevokeSessionByHash(ctx, HashRefreshToken(refreshToken))
}

// User loads a user and its server-side Pro entitlement.
func (s *Service) User(ctx context.Context, id uuid.UUID) (dbq.User, bool, error) {
	u, err := s.q.GetUserByID(ctx, id)
	if err != nil {
		return dbq.User{}, false, err
	}
	pro, err := s.q.HasActiveEntitlement(ctx, id)
	if err != nil {
		return dbq.User{}, false, err
	}
	return u, pro, nil
}

func (s *Service) startSession(ctx context.Context, q *dbq.Queries, u dbq.User, deviceID string) (Session, error) {
	refresh, hash, err := NewRefreshToken()
	if err != nil {
		return Session{}, err
	}
	refreshExp := time.Now().Add(s.refreshTTL)
	if _, err := q.CreateSession(ctx, dbq.CreateSessionParams{
		UserID: u.ID, RefreshTokenHash: hash, DeviceID: validDeviceID(deviceID), ExpiresAt: refreshExp,
	}); err != nil {
		return Session{}, err
	}
	access, accessExp, err := s.tokens.Issue(u.ID)
	if err != nil {
		return Session{}, err
	}
	return Session{AccessToken: access, AccessExpiresAt: accessExp, RefreshToken: refresh, RefreshExpiresAt: refreshExp, User: u}, nil
}

func isUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}
