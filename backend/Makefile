.PHONY: run test lint sqlc build

run:
	go run ./cmd/api

test:
	go test -race ./...

lint:
	go vet ./...
	golangci-lint run ./...

sqlc:
	sqlc generate

build:
	CGO_ENABLED=0 go build -o bin/api ./cmd/api
