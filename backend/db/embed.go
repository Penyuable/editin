// Package db embeds the SQL migrations so the API binary can apply them on start.
package db

import "embed"

// Migrations holds goose migration files.
//
//go:embed migrations/*.sql
var Migrations embed.FS
