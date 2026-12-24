// Migration runner (T-020). Applies db/migrations/*.sql in file-name order, each in its own transaction,
// and records (version, sha256, applied_at) in schema_migrations. Already-applied versions are skipped;
// an applied file whose content changed stops the run (migrations are append-only).
// Runs with the database owner connection, never with the service role.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type pg from "pg";

export interface MigrationResult {
  readonly applied: readonly string[];
  readonly skipped: readonly string[];
}

export async function runMigrations(ownerPool: pg.Pool, directory: string): Promise<MigrationResult> {
  const client = await ownerPool.connect();
  try {
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const files = (await readdir(directory)).filter((name) => /^[0-9]{4}_[a-z0-9_]+\.sql$/.test(name)).sort();
    const applied: string[] = [];
    const skipped: string[] = [];
    for (const file of files) {
      const version = file.slice(0, -4);
      const sql = await readFile(join(directory, file), "utf8");
      const sha256 = createHash("sha256").update(sql).digest("hex");
      const existing = await client.query<{ sha256: string }>("SELECT sha256 FROM schema_migrations WHERE version = $1", [version]);
      const recorded = existing.rows[0];
      if (recorded !== undefined) {
        if (recorded.sha256 !== sha256) throw new Error(`Migration ${version} changed after it was applied`);
        skipped.push(version);
        continue;
      }
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (version, sha256) VALUES ($1, $2)", [version, sha256]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
      applied.push(version);
    }
    return { applied, skipped };
  } finally {
    client.release();
  }
}
