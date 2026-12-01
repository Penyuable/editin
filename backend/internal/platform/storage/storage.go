// Package storage issues presigned URLs for S3-compatible object storage (AWS S3, Cloudflare R2, MinIO).
package storage

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"sync"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

// Presigned is a URL the client can call directly against object storage.
type Presigned struct {
	URL       string
	Method    string
	ExpiresAt time.Time
	Headers   map[string]string
}

// ErrNotFound is returned by Stat when the object does not exist.
var ErrNotFound = errors.New("object not found")

// Store is the object-storage operations the API needs.
type Store interface {
	PresignPut(ctx context.Context, key, contentType string, ttl time.Duration) (Presigned, error)
	PresignGet(ctx context.Context, key string, ttl time.Duration) (Presigned, error)
	// Stat returns the object size, or ErrNotFound.
	Stat(ctx context.Context, key string) (int64, error)
	// DeletePrefix removes every object whose key starts with prefix.
	DeletePrefix(ctx context.Context, prefix string) error
}

// S3 implements Store with minio-go.
type S3 struct {
	client *minio.Client
	bucket string
}

// NewS3 creates an S3-compatible store.
func NewS3(endpoint, region, bucket, accessKey, secretKey string, useSSL bool) (*S3, error) {
	if endpoint == "" || bucket == "" {
		return nil, errors.New("storage: endpoint and bucket are required")
	}
	c, err := minio.New(endpoint, &minio.Options{
		Creds:  credentials.NewStaticV4(accessKey, secretKey, ""),
		Secure: useSSL,
		Region: region,
	})
	if err != nil {
		return nil, fmt.Errorf("storage: %w", err)
	}
	return &S3{client: c, bucket: bucket}, nil
}

// PresignPut signs a PUT bound to the given Content-Type.
func (s *S3) PresignPut(ctx context.Context, key, contentType string, ttl time.Duration) (Presigned, error) {
	h := http.Header{}
	h.Set("Content-Type", contentType)
	u, err := s.client.PresignHeader(ctx, http.MethodPut, s.bucket, key, ttl, url.Values{}, h)
	if err != nil {
		return Presigned{}, err
	}
	return Presigned{
		URL: u.String(), Method: http.MethodPut, ExpiresAt: time.Now().Add(ttl),
		Headers: map[string]string{"Content-Type": contentType},
	}, nil
}

// PresignGet signs a GET.
func (s *S3) PresignGet(ctx context.Context, key string, ttl time.Duration) (Presigned, error) {
	u, err := s.client.PresignedGetObject(ctx, s.bucket, key, ttl, url.Values{})
	if err != nil {
		return Presigned{}, err
	}
	return Presigned{URL: u.String(), Method: http.MethodGet, ExpiresAt: time.Now().Add(ttl)}, nil
}

// Stat returns the object size.
func (s *S3) Stat(ctx context.Context, key string) (int64, error) {
	info, err := s.client.StatObject(ctx, s.bucket, key, minio.StatObjectOptions{})
	if err != nil {
		if minio.ToErrorResponse(err).StatusCode == http.StatusNotFound {
			return 0, ErrNotFound
		}
		return 0, err
	}
	return info.Size, nil
}

// DeletePrefix removes all objects under prefix.
func (s *S3) DeletePrefix(ctx context.Context, prefix string) error {
	objects := s.client.ListObjects(ctx, s.bucket, minio.ListObjectsOptions{Prefix: prefix, Recursive: true})
	for e := range s.client.RemoveObjects(ctx, s.bucket, objects, minio.RemoveObjectsOptions{}) {
		if e.Err != nil {
			return e.Err
		}
	}
	return nil
}

// Memory is an in-process Store used in tests and in dev without S3.
// Objects are "uploaded" by calling Put directly.
type Memory struct {
	mu      sync.Mutex
	BaseURL string
	objects map[string]int64
}

// NewMemory creates an empty in-memory store.
func NewMemory(baseURL string) *Memory {
	return &Memory{BaseURL: baseURL, objects: map[string]int64{}}
}

// Put records an object of the given size.
func (m *Memory) Put(key string, size int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.objects[key] = size
}

// PresignPut implements Store.
func (m *Memory) PresignPut(_ context.Context, key, contentType string, ttl time.Duration) (Presigned, error) {
	return Presigned{
		URL: m.BaseURL + "/" + url.PathEscape(key) + "?sig=test", Method: http.MethodPut,
		ExpiresAt: time.Now().Add(ttl), Headers: map[string]string{"Content-Type": contentType},
	}, nil
}

// PresignGet implements Store.
func (m *Memory) PresignGet(_ context.Context, key string, ttl time.Duration) (Presigned, error) {
	return Presigned{URL: m.BaseURL + "/" + url.PathEscape(key) + "?sig=test", Method: http.MethodGet, ExpiresAt: time.Now().Add(ttl)}, nil
}

// DeletePrefix implements Store.
func (m *Memory) DeletePrefix(_ context.Context, prefix string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for k := range m.objects {
		if len(k) >= len(prefix) && k[:len(prefix)] == prefix {
			delete(m.objects, k)
		}
	}
	return nil
}

// Stat implements Store.
func (m *Memory) Stat(_ context.Context, key string) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if n, ok := m.objects[key]; ok {
		return n, nil
	}
	return 0, ErrNotFound
}
