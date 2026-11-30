import { Database } from "./sqlite.ts";
import schemaSql from "./schema.sql" with { type: "text" };

export interface Migration {
  version: number;
  name: string;
  sql?: string;
  /**
   * For a step SQL cannot express idempotently. `ADD COLUMN` has no
   * `IF NOT EXISTS`, and every migration also has to be a no-op on a fresh
   * database, which gets the whole of `schema.sql` as version 1.
   */
  apply?: (db: Database) => void;
}

/**
 * Append-only list, keyed by `PRAGMA user_version`. Version 1 is
 * `schema.sql`; later versions add their own statements.
 */
export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: "initial schema", sql: schemaSql },
  {
    version: 2,
    name: "model_probes",
    // Also in schema.sql, so a fresh database gets it from version 1 and
    // this is a no-op there; an existing one gets it here.
    sql: `
      CREATE TABLE IF NOT EXISTS model_probes (
        path TEXT PRIMARY KEY,
        size INTEGER NOT NULL, mtime INTEGER NOT NULL,
        arch TEXT,
        probed_at INTEGER NOT NULL
      );
    `,
  },
  {
    version: 3,
    name: "per-model strength range",
    // Also in schema.sql, so a fresh database already has these and this does
    // nothing; an existing one gets them here. NULL means the default range,
    // so nothing has to be backfilled.
    apply: (db) => {
      const present = new Set(
        db.prepare("PRAGMA table_info(models)")
          .values<[number, string]>()
          .map(([, name]) => name),
      );
      for (const column of ["strength_min", "strength_max"]) {
        if (present.has(column)) continue;
        db.exec(`ALTER TABLE models ADD COLUMN ${column} REAL`);
      }
    },
  },
  {
    version: 4,
    name: "probe detector version",
    // Existing rows get 0, older than every real detector version, so the
    // next scan re-reads them — which is the point: a family added after a
    // file was probed never reached that file otherwise (§6).
    apply: (db) => {
      const present = new Set(
        db.prepare("PRAGMA table_info(model_probes)")
          .values<[number, string]>()
          .map(([, name]) => name),
      );
      if (!present.has("detector")) {
        db.exec(
          "ALTER TABLE model_probes ADD COLUMN detector INTEGER NOT NULL DEFAULT 0",
        );
      }
    },
  },
  {
    version: 5,
    name: "per-file hashes and hidden models",
    // Both are in schema.sql, so a fresh database has them from version 1 and
    // this does nothing there. `model_files` is backfilled from `models`, so
    // an existing library is not re-hashed wholesale — only the paths that
    // never won their hash, which are the ones that were looping.
    apply: (db) => {
      const columns = new Set(
        db.prepare("PRAGMA table_info(models)")
          .values<[number, string]>()
          .map(([, name]) => name),
      );
      if (!columns.has("hidden")) {
        db.exec(
          "ALTER TABLE models ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0",
        );
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS model_files (
          path TEXT PRIMARY KEY,
          size INTEGER NOT NULL, mtime INTEGER NOT NULL,
          hash TEXT NOT NULL,
          hashed_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS model_files_hash ON model_files(hash);
        INSERT OR IGNORE INTO model_files (path, size, mtime, hash, hashed_at)
          SELECT path, size, mtime, hash, last_seen_at FROM models;
      `);
    },
  },
  {
    version: 6,
    name: "input duration",
    // Audio inputs have a length and no dimensions (DESIGN-AUDIO §5). Also
    // in schema.sql, so a fresh database gets it at version 1 and this does
    // nothing there; NULL means "not measured", which every existing row is.
    apply: (db) => {
      const present = new Set(
        db.prepare("PRAGMA table_info(inputs)")
          .values<[number, string]>()
          .map(([, name]) => name),
      );
      if (!present.has("duration_ms")) {
        db.exec("ALTER TABLE inputs ADD COLUMN duration_ms INTEGER");
      }
    },
  },
  {
    version: 7,
    name: "output tone",
    // What a take was asked to sound like, which colours its waveform and
    // captions its tile (DESIGN-AUDIO §11.5). Also in schema.sql, so a fresh
    // database gets it at version 1 and this does nothing there. NULL is
    // "no tone", which every existing row is and every image always will be
    // — `deno task reindex` fills it in for the takes whose workflow says
    // where it lives.
    apply: (db) => {
      const present = new Set(
        db.prepare("PRAGMA table_info(outputs)")
          .values<[number, string]>()
          .map(([, name]) => name),
      );
      if (!present.has("tone")) {
        db.exec("ALTER TABLE outputs ADD COLUMN tone TEXT");
      }
    },
  },
  {
    version: 8,
    name: "job and output origin",
    // Who asked for a run and why (§6.2): `ui` for the app itself, or
    // `llm:<model>` from the MCP bridge. Also in schema.sql, so a fresh
    // database gets these at version 1 and this does nothing there. NULL is
    // "unknown", which every existing row is and stays — an output made
    // before the block existed was not made by anything we can now name, and
    // backfilling it as `ui` would be inventing a fact. `reindex` fills in
    // what the sidecars of newer runs record.
    apply: (db) => {
      const columnsOf = (table: string) =>
        new Set(
          db.prepare(`PRAGMA table_info(${table})`)
            .values<[number, string]>()
            .map(([, name]) => name),
        );
      for (const table of ["jobs", "outputs"]) {
        const present = columnsOf(table);
        for (
          const column of ["origin_source", "origin_project", "origin_note"]
        ) {
          if (present.has(column)) continue;
          db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
        }
      }
      db.exec(
        `CREATE INDEX IF NOT EXISTS outputs_project
           ON outputs(origin_project, created_at DESC)`,
      );
    },
  },
  {
    version: 9,
    name: "output notes",
    // What a person said about one output after looking at it (§6.2), and
    // the search index that has to know about it. Also in schema.sql, so a
    // fresh database gets both at version 1 and this does nothing there.
    //
    // The FTS table is external-content, so its columns have to match what
    // it is told to read: adding one means recreating it and rebuilding,
    // which is one statement and costs a pass over the prompts.
    apply: (db) => {
      const present = new Set(
        db.prepare("PRAGMA table_info(outputs)")
          .values<[number, string]>()
          .map(([, name]) => name),
      );
      if (!present.has("notes")) {
        db.exec("ALTER TABLE outputs ADD COLUMN notes TEXT");
      }
      const indexed = new Set(
        db.prepare("PRAGMA table_info(outputs_fts)")
          .values<[number, string]>()
          .map(([, name]) => name),
      );
      if (!indexed.has("notes")) {
        db.exec(`
          DROP TABLE IF EXISTS outputs_fts;
          CREATE VIRTUAL TABLE outputs_fts USING fts5(
            prompt, notes, content='outputs', content_rowid='rowid'
          );
          INSERT INTO outputs_fts (outputs_fts) VALUES ('rebuild');
        `);
      }
    },
  },
  {
    version: 10,
    name: "imported media provenance",
    // DESIGN-MODEL-IMPORT §9. Where a sample or an output came from when this
    // app did not make it (§5.4), what a model wants in a prompt (§5.5), and
    // the index that makes re-running `forge models` free. All of it is in
    // schema.sql too, so a fresh database gets it at version 1 and this does
    // nothing there.
    //
    // Nothing is backfilled and nothing needs to be: NULL reads as "this app
    // made it", which is true of every row that exists.
    //
    // `models.civitai_json` needs no statement here — it has been in
    // schema.sql since version 1 and has simply never been written.
    apply: (db) => {
      const columnsOf = (table: string) =>
        new Set(
          db.prepare(`PRAGMA table_info(${table})`)
            .values<[number, string]>()
            .map(([, name]) => name),
        );
      for (const table of ["outputs", "samples"]) {
        if (columnsOf(table).has("source_json")) continue;
        db.exec(`ALTER TABLE ${table} ADD COLUMN source_json TEXT`);
      }
      if (!columnsOf("models").has("trigger_words_json")) {
        db.exec("ALTER TABLE models ADD COLUMN trigger_words_json TEXT");
      }
      // The only statement here that can fail on an existing database, and
      // only if two samples already share a model and a source URL. None can:
      // `source_url` has been NULL on every sample ever written, because
      // nothing has ever set it. Should that stop being true, this fails
      // inside the migration's transaction and rolls back, which is right.
      db.exec(
        `CREATE UNIQUE INDEX IF NOT EXISTS samples_source
           ON samples(model_hash, source_url) WHERE source_url IS NOT NULL`,
      );
    },
  },
  {
    version: 11,
    name: "model summary",
    // DESIGN.md §8.1: one or two sentences saying what a model is, beside
    // `notes`, which say what was learned using it. In schema.sql too, so
    // this does nothing on a fresh database.
    apply: (db) => {
      const columns = new Set(
        db.prepare("PRAGMA table_info(models)")
          .values<[number, string]>()
          .map(([, name]) => name),
      );
      if (!columns.has("summary")) {
        db.exec("ALTER TABLE models ADD COLUMN summary TEXT");
      }
    },
  },
  {
    version: 12,
    name: "sample checksums",
    // DESIGN.md §8.3: the same file is one sample of a model, whichever way
    // it arrived — two links to one image, a file dropped twice, a promotion
    // repeated. In schema.sql too, so this does nothing on a fresh database.
    // Existing rows stay NULL, which the index ignores; the sample store
    // hashes them in the background and merges what turns out to be the same
    // file (`SampleStore.backfillContentHashes`).
    apply: (db) => {
      const columns = new Set(
        db.prepare("PRAGMA table_info(samples)")
          .values<[number, string]>()
          .map(([, name]) => name),
      );
      if (!columns.has("sha256")) {
        db.exec("ALTER TABLE samples ADD COLUMN sha256 TEXT");
      }
      db.exec(
        `CREATE UNIQUE INDEX IF NOT EXISTS samples_content
           ON samples(model_hash, sha256) WHERE sha256 IS NOT NULL`,
      );
    },
  },
  {
    version: 13,
    name: "the template an output was made with",
    // DESIGN.md §4.8, §6.2: which template filled the panel a job was
    // submitted from, on the job and on every output, for `?template=`. In
    // schema.sql too, so this does nothing on a fresh database. Existing
    // rows stay NULL: nothing before this recorded a template, and a
    // sidecar written before it has none for `reindex` to find.
    apply: (db) => {
      const columnsOf = (table: string) =>
        new Set(
          db.prepare(`PRAGMA table_info(${table})`)
            .values<[number, string]>()
            .map(([, name]) => name),
        );
      for (const table of ["jobs", "outputs"]) {
        const present = columnsOf(table);
        if (!present.has("template_id")) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN template_id TEXT`);
        }
        if (!present.has("template_name")) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN template_name TEXT`);
        }
      }
      db.exec(
        `CREATE INDEX IF NOT EXISTS outputs_template
           ON outputs(template_id, created_at DESC)`,
      );
    },
  },
  {
    version: 14,
    name: "pixel hashes, for finding the output a pasted picture came from",
    // DESIGN.md §9: a paste is the browser's re-encoding of a picture, so its
    // bytes match no output while its pixels do. A cache of the media, filled
    // in after boot for what predates it; nothing here backfills, because
    // hashing every output is not a migration's job.
    apply: (db) => {
      for (const table of ["outputs", "inputs"]) {
        const present = new Set(
          db.prepare(`PRAGMA table_info(${table})`)
            .values<[number, string]>()
            .map(([, name]) => name),
        );
        if (!present.has("pixel_hash")) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN pixel_hash TEXT`);
        }
      }
      db.exec(
        `CREATE INDEX IF NOT EXISTS outputs_pixels
           ON outputs(pixel_hash) WHERE pixel_hash <> ''`,
      );
    },
  },
  {
    version: 15,
    name: "file migrations",
    // DESIGN.md §3.2: work on media files rather than rows — drawing a
    // thumbnail for every output — cannot run inside this transaction, and
    // takes minutes on a big gallery. It runs at boot, before the server
    // answers, and records here when it has finished, so it runs once and
    // its end is a row anyone can look at. In schema.sql too, so this does
    // nothing on a fresh database.
    sql: `CREATE TABLE IF NOT EXISTS file_migrations (
      name TEXT PRIMARY KEY, done_at INTEGER NOT NULL
    );`,
  },
];

export const SCHEMA_VERSION: number =
  MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;

/** Production pragmas; tests open databases through the same function. */
export function applyPragmas(db: Database): void {
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
}

export function schemaVersion(db: Database): number {
  const row = db.prepare("PRAGMA user_version").value<[number]>();
  return row?.[0] ?? 0;
}

/** Run every migration newer than the file's `user_version`. */
export function migrate(db: Database): number {
  let version = schemaVersion(db);
  for (const migration of MIGRATIONS) {
    if (migration.version <= version) continue;
    db.exec("BEGIN");
    try {
      if (migration.sql) db.exec(migration.sql);
      migration.apply?.(db);
      db.exec(`PRAGMA user_version = ${migration.version}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw new Error(
        `migration ${migration.version} (${migration.name}) failed: ${
          error instanceof Error ? error.message : error
        }`,
        { cause: error },
      );
    }
    version = migration.version;
  }
  return version;
}

/** Open `app.db` in WAL mode and bring it up to `SCHEMA_VERSION`. */
export function openDatabase(path: string): Database {
  const db = new Database(path);
  try {
    applyPragmas(db);
    migrate(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}
