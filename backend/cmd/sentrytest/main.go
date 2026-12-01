// Command sentrytest sends one test error to Sentry so the backend side of TUGAS 0.3
// ("test error appears in Sentry from both sides") can be checked per environment.
//
//	SENTRY_DSN=... APP_ENV=staging go run ./cmd/sentrytest
package main

import (
	"errors"
	"fmt"
	"os"
	"time"

	"github.com/getsentry/sentry-go"
)

func main() {
	dsn := os.Getenv("SENTRY_DSN")
	if dsn == "" {
		fmt.Fprintln(os.Stderr, "SENTRY_DSN is not set")
		os.Exit(2)
	}
	if err := sentry.Init(sentry.ClientOptions{Dsn: dsn, Environment: os.Getenv("APP_ENV"), Release: os.Getenv("RELEASE")}); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	id := sentry.CaptureException(errors.New("klipr backend test error"))
	if !sentry.Flush(5 * time.Second) {
		fmt.Fprintln(os.Stderr, "timed out sending event")
		os.Exit(1)
	}
	fmt.Println("sent event", *id)
}
