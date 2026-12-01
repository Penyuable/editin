import * as SQLite from 'expo-sqlite';

/**
 * Local index (SQLite) of projects, sync state and the LUT/preset library.
 * Project documents themselves live in files written atomically (see projects.ts).
 * Schema changes here are additive migrations keyed by PRAGMA user_version.
 */
let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

const MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS projects (
     id TEXT PRIMARY KEY NOT NULL,
     name TEXT NOT NULL,
     updated_at INTEGER NOT NULL,
     duration REAL NOT NULL DEFAULT 0,
     thumbnail TEXT,
     deleted INTEGER NOT NULL DEFAULT 0
   );
   CREATE TABLE IF NOT EXISTS sync_state (
     project_id TEXT PRIMARY KEY NOT NULL,
     server_version INTEGER NOT NULL DEFAULT 0,
     dirty INTEGER NOT NULL DEFAULT 1,
     attempts INTEGER NOT NULL DEFAULT 0,
     next_attempt_at INTEGER NOT NULL DEFAULT 0,
     conflict TEXT
   );
   CREATE TABLE IF NOT EXISTS library (
     id TEXT PRIMARY KEY NOT NULL,
     type TEXT NOT NULL CHECK (type IN ('lut', 'preset')),
     name TEXT NOT NULL,
     path TEXT,
     data TEXT,
     meta TEXT NOT NULL DEFAULT '{}',
     remote_id TEXT,
     synced INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL
   );
   CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY NOT NULL, v TEXT NOT NULL);`,
];

export function db(): Promise<SQLite.SQLiteDatabase> {
  if (!dbPromise) {
    dbPromise = (async () => {
      const d = await SQLite.openDatabaseAsync('klipr.db');
      await d.execAsync('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
      const row = await d.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
      const current = row?.user_version ?? 0;
      for (let v = current; v < MIGRATIONS.length; v++) {
        await d.withTransactionAsync(async () => {
          await d.execAsync(MIGRATIONS[v]!);
          await d.execAsync(`PRAGMA user_version = ${v + 1}`);
        });
      }
      return d;
    })();
  }
  return dbPromise;
}

export async function kvGet(k: string): Promise<string | null> {
  const r = await (await db()).getFirstAsync<{ v: string }>('SELECT v FROM kv WHERE k = ?', k);
  return r?.v ?? null;
}

export async function kvSet(k: string, v: string): Promise<void> {
  await (await db()).runAsync('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, v);
}
