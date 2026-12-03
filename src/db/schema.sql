-- ForgeUI schema, verbatim from DESIGN.md §7. The database is a derived index:
-- every row about outputs, inputs and samples can be rebuilt from files and
-- sidecars by `deno task reindex`. No foreign keys point at workflows.

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,            -- ULID
  prompt_id TEXT,                 -- ComfyUI id
  workflow_id TEXT, workflow_hash TEXT,
  status TEXT NOT NULL,           -- queued|running|done|failed|cancelled
  params_json TEXT NOT NULL,
  api_graph_json TEXT NOT NULL,   -- the rewritten graph that was queued (enables retry of failed jobs)
  progress_json TEXT,             -- {pct, eta_ms, node_id, node_label, node_index, node_total, step, max}
  error_json TEXT,
  origin_source TEXT,             -- ui | llm:<model-id>; NULL on rows older than §6.2's origin block
  origin_project TEXT, origin_note TEXT,
  created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER,
  template_id TEXT, template_name TEXT  -- the template it was made with (§4.8, §6.2); no FK
);

CREATE TABLE outputs (
  id TEXT PRIMARY KEY,            -- <jobid>-<n>
  job_id TEXT,                    -- no FK; index is rebuildable from sidecars
  path TEXT NOT NULL UNIQUE,      -- relative to <appdata>
  sidecar_path TEXT NOT NULL,
  kind TEXT NOT NULL,             -- image|video
  width INTEGER, height INTEGER, duration_ms INTEGER,
  sha256 TEXT,
  workflow_id TEXT, workflow_hash TEXT, family TEXT,
  prompt TEXT,                    -- denormalised for search
  tone TEXT,                      -- audio: what it was asked to sound like (DESIGN-AUDIO §11.5)
  origin_source TEXT, origin_project TEXT, origin_note TEXT,  -- denormalised from the sidecar's `origin` (§6.2)
  source_json TEXT,               -- where imported media came from; NULL = this app made it (DESIGN-MODEL-IMPORT §5.4)
  notes TEXT,                     -- what a person said about this one afterwards (§6.2); searched with the prompt
  params_json TEXT NOT NULL,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  template_id TEXT, template_name TEXT,  -- from the sidecar's `template` (§6.2); no FK, as for workflows
  pixel_hash TEXT                 -- PNG pixels, how a paste finds its parent (§9); '' = not a PNG; a cache of the file
);
CREATE INDEX outputs_created ON outputs(created_at DESC, id DESC);
CREATE INDEX outputs_workflow ON outputs(workflow_id, created_at DESC);
CREATE INDEX outputs_project ON outputs(origin_project, created_at DESC);
CREATE INDEX outputs_template ON outputs(template_id, created_at DESC);
CREATE INDEX outputs_pixels ON outputs(pixel_hash) WHERE pixel_hash <> '';
CREATE VIRTUAL TABLE outputs_fts USING fts5(prompt, notes, content='outputs', content_rowid='rowid');

CREATE TABLE models (
  hash TEXT PRIMARY KEY,          -- sha256 of file
  path TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,             -- checkpoint|lora|vae|controlnet|…
  size INTEGER NOT NULL, mtime INTEGER NOT NULL,
  display_name TEXT,              -- editable; NULL → basename(path) minus extension
  family TEXT,                    -- user- or civitai-derived
  civitai_json TEXT,              -- the normalised source record (DESIGN-MODEL-IMPORT §5.5); raw copy in models-meta/<hash>/
  trigger_words_json TEXT,        -- what this model wants in a prompt; NULL = nobody has told us (§5.5)
  notes TEXT, tags_json TEXT,     -- notes: annotations, what was learned using it (§8.1)
  summary TEXT,                   -- one or two sentences: what this model is (§8.1)
  strength_min REAL, strength_max REAL,  -- what a LoRA's sliders span; NULL → the -2..2 default (§8.1)
  thumb_path TEXT,                -- chosen sample's media, or NULL → most recent output → empty plate
  output_count INTEGER NOT NULL DEFAULT 0,  -- derived from output_models; maintained on insert/delete and by reindex
  last_used_at INTEGER,           -- derived: max(outputs.created_at) over output_models; same maintenance
  hidden INTEGER NOT NULL DEFAULT 0,  -- kept out of the Generate pickers (§8.1)
  last_seen_at INTEGER NOT NULL
);

-- What each *file* hashed to. `models` is keyed by content, so two identical
-- files at two paths are one row there and the second overwrites the first;
-- the losing path then had no row at all, which reads as "still hashing" and
-- got it re-queued on every rescan, for ever. A file is identified by its
-- path, and this is where that lives (§8.1).
CREATE TABLE model_files (
  path TEXT PRIMARY KEY,
  size INTEGER NOT NULL, mtime INTEGER NOT NULL,  -- re-hash when either moves
  hash TEXT NOT NULL,
  hashed_at INTEGER NOT NULL
);
CREATE INDEX model_files_hash ON model_files(hash);

CREATE TABLE model_probes (      -- derived: what a file's header says it is
  path TEXT PRIMARY KEY,
  size INTEGER NOT NULL, mtime INTEGER NOT NULL,  -- re-probe when either moves
  arch TEXT,                      -- a FAMILIES entry, or NULL when unrecognised
  detector INTEGER NOT NULL DEFAULT 0,  -- re-probe when the detector moves too (§6)
  probed_at INTEGER NOT NULL
);

CREATE TABLE output_models (      -- discoverability: what used what
  output_id TEXT NOT NULL, model_hash TEXT NOT NULL, role TEXT NOT NULL,
  PRIMARY KEY (output_id, model_hash, role)
);
CREATE INDEX output_models_model ON output_models(model_hash);

CREATE TABLE inputs (
  sha256 TEXT PRIMARY KEY,
  path TEXT NOT NULL, ext TEXT NOT NULL,
  kind TEXT NOT NULL,             -- image|mask|video|audio
  width INTEGER, height INTEGER,  -- null for audio, which has neither
  duration_ms INTEGER,            -- audio only, from ffprobe
  original_name TEXT, derived_from_output TEXT,
  created_at INTEGER NOT NULL,
  pixel_hash TEXT                 -- PNG pixels, for finding the output it came from (§9); '' = not a PNG
);
CREATE TABLE output_inputs (
  output_id TEXT NOT NULL, input_sha256 TEXT NOT NULL, param_key TEXT NOT NULL,
  PRIMARY KEY (output_id, input_sha256, param_key)
);

CREATE TABLE samples (
  id TEXT PRIMARY KEY,
  model_hash TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE, sidecar_path TEXT NOT NULL,
  kind TEXT NOT NULL, source_url TEXT,
  source_json TEXT,               -- the §5.4 provenance block; NULL = this app made it
  params_json TEXT, created_at INTEGER NOT NULL,
  sha256 TEXT                     -- of the file; NULL until hashed (§8.3)
);
CREATE INDEX samples_model ON samples(model_hash);
-- Re-importing the same image is a no-op rather than a duplicate (§7.2).
CREATE UNIQUE INDEX samples_source ON samples(model_hash, source_url)
  WHERE source_url IS NOT NULL;
-- The same bytes are one sample of a model, however they arrived (§8.3).
CREATE UNIQUE INDEX samples_content ON samples(model_hash, sha256)
  WHERE sha256 IS NOT NULL;

CREATE TABLE node_timings (       -- for progress estimation
  workflow_hash TEXT NOT NULL, node_id TEXT NOT NULL,
  ewma_ms REAL NOT NULL, samples INTEGER NOT NULL,
  PRIMARY KEY (workflow_hash, node_id)
);

CREATE TABLE file_migrations (    -- one-off work on media files, by name (§3.2)
  name TEXT PRIMARY KEY, done_at INTEGER NOT NULL
);
