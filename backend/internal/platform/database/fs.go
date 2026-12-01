package database

import (
	"io/fs"

	"klipr/backend/db"
)

func mustSub() fs.FS {
	sub, err := fs.Sub(db.Migrations, "migrations")
	if err != nil {
		panic(err) // embedded path is static; failing here is a build defect
	}
	return sub
}
