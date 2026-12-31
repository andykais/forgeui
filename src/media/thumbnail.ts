import { dirname, extname, join } from "@std/path";
import { type DataPaths, diskPath } from "../config/paths.ts";
import { ffmpegAvailable } from "./audio.ts";
import { scaleFilter } from "./resize.ts";

/**
 * The small picture every image and video is drawn by in a grid (§3, §11.5).
 *
 * A 500px WebP on the longer side, written once and kept under
 * `<appdata>/thumbnails/500/`, at the media's stored path plus `.webp`:
 * `outputs/2026/11/30/01J-0.png` →
 * `thumbnails/500/outputs/2026/11/30/01J-0.png.webp`. Appending rather than
 * replacing the extension keeps `a.png` and `a.mp4` from sharing one. The
 * size is the folder and the format is the suffix, so drawing them any
 * other way is a different path: never a stale file served under the new
 * name, and the old folder is deleted whole once the new one is complete.
 *
 * It is a cache of the media, never a record: nothing in `app.db` or a
 * sidecar names it, and the path is derived from the media's. That is also why it sits
 * under `<appdata>` rather than beside the outputs — `outputs.dir` can move
 * the outputs to another disk and the thumbnails stay valid, because they
 * are keyed by the stored path, which does not change.
 *
 * A video is pictured by its first frame. Sound already has its waveform
 * (`media/audio.ts`), so it has no thumbnail here.
 *
 * Drawn in exactly two places, both where media is made — job completion
 * and a new sample — and once, explicitly, for everything that predates
 * thumbnails: {@link migrateThumbnails}, which runs at boot before the
 * server answers and records that it finished. Nothing is drawn when a
 * thumbnail is asked for: the route serves what is on disk or answers 404.
 * That keeps the cost in one measurable place rather than spread over weeks
 * of scrolling.
 *
 * A machine without ffmpeg draws the full-size file instead; it does not
 * lose the tile.
 */

/** The longer side, in pixels. Never enlarged past the source. */
export const THUMB_EDGE = 500;
export const THUMB_SUFFIX = ".webp";

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  // Only ever a sample: no workflow writes one (§8.3).
  ".avif",
]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".webm", ".mkv", ".mov"]);

/** What a stored path can be thumbnailed as, from its extension alone. */
export function thumbnailKind(stored: string): "image" | "video" | null {
  const ext = extname(stored).toLowerCase();
  if (IMAGE_EXTENSIONS.has(ext)) return "image";
  if (VIDEO_EXTENSIONS.has(ext)) return "video";
  return null;
}

/**
 * A stored media path → where its thumbnail lives. The stored path is
 * checked the same way every other reader checks it ({@link diskPath}), so a
 * path that would escape a media folder cannot name a file outside
 * `thumbnails/` either.
 */
export function thumbnailPath(paths: DataPaths, stored: string): string {
  diskPath(paths, stored);
  const normalized = stored.replaceAll("\\", "/");
  return join(thumbnailRoot(paths), ...normalized.split("/")) + THUMB_SUFFIX;
}

/** `thumbnails/500`: every thumbnail of the current size, and nothing else. */
export function thumbnailRoot(paths: DataPaths): string {
  return join(paths.thumbnails, String(THUMB_EDGE));
}

function ffmpegArgs(source: string, destination: string): string[] {
  return [
    "-nostdin",
    "-v",
    "error",
    "-y",
    "-i",
    source,
    "-vf",
    scaleFilter(THUMB_EDGE, false),
    "-frames:v",
    "1",
    "-an",
    "-c:v",
    "libwebp",
    "-quality",
    "80",
    "-f",
    "webp",
    destination,
  ];
}

/** Draw one thumbnail; null when it cannot be drawn. Overwrites nothing. */
async function draw(
  source: string,
  destination: string,
): Promise<string | null> {
  if (await exists(destination)) return destination;
  if (!await exists(source)) return null;
  if (!await ffmpegAvailable()) return null;
  await Deno.mkdir(dirname(destination), { recursive: true });
  // Drawn beside the destination and renamed into place, so a request that
  // arrives mid-write never sees half a file — and caches it for a year.
  const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
  try {
    const { code } = await new Deno.Command("ffmpeg", {
      args: ffmpegArgs(source, temporary),
      stdin: "null",
      stdout: "null",
      stderr: "null",
    }).output();
    if (code !== 0) return null;
    await Deno.rename(temporary, destination);
    return destination;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  } finally {
    await Deno.remove(temporary).catch(() => {});
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

/** The thumbnail on disk, if there is one. Never draws. */
export async function existingThumbnail(
  paths: DataPaths,
  stored: string,
): Promise<string | null> {
  if (thumbnailKind(stored) === null) return null;
  const path = thumbnailPath(paths, stored);
  return await exists(path) ? path : null;
}

/**
 * Draw the thumbnail of media that was just made: a finished job's output, a
 * new sample. Best-effort — a file ffmpeg will not read still counts as an
 * output, and draws its full-size file in the grid.
 */
export async function writeThumbnail(
  paths: DataPaths,
  stored: string,
): Promise<void> {
  if (thumbnailKind(stored) === null) return;
  try {
    const drawn = await draw(
      diskPath(paths, stored),
      thumbnailPath(paths, stored),
    );
    if (drawn === null && await ffmpegAvailable()) {
      console.error(`could not draw the thumbnail of ${stored}`);
    }
  } catch (error) {
    console.error(`could not draw the thumbnail of ${stored}:`, error);
  }
}

/** The thumbnail goes when its media does. */
export async function removeThumbnail(
  paths: DataPaths,
  stored: string,
): Promise<void> {
  try {
    await Deno.remove(thumbnailPath(paths, stored));
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

/**
 * The name `file_migrations` records the thumbnail migration under. It is
 * the size, as the folder is: another size is another folder and another
 * name, so the migration runs again and draws every file into the new one.
 * (Another format changes the suffix, and is a new name here too.)
 */
export const THUMBNAIL_MIGRATION = `thumbnails-${THUMB_EDGE}`;

export interface ThumbnailMigrationResult {
  /** False when it had already run, or could not run (no ffmpeg). */
  ran: boolean;
  total: number;
  drawn: number;
  /** Already there: drawn at completion since, or by an interrupted run. */
  skipped: number;
  /** Stored paths ffmpeg would not draw — a missing or unreadable file. */
  failed: string[];
  ms: number;
}

/**
 * Every image and video output and sample that predates thumbnails, drawn
 * once (§3.2). Runs at boot, before the server answers, and is recorded in
 * `file_migrations` when it finishes, so later boots do not walk anything.
 *
 * Several ffmpeg processes at once — nothing else is running yet. An
 * interrupted run is simply started again on the next boot; what it drew is
 * kept and skipped. A file that cannot be drawn is logged and does not stop
 * it: the grid draws that one full-size, as before. With no ffmpeg on the
 * machine it does not run and is not recorded, so it runs once ffmpeg is
 * installed.
 */
export async function migrateThumbnails(
  options: {
    paths: DataPaths;
    stored: string[];
    isDone: () => boolean;
    markDone: () => void;
    log?: (line: string) => void;
    concurrency?: number;
  },
): Promise<ThumbnailMigrationResult> {
  const started = Date.now();
  const result: ThumbnailMigrationResult = {
    ran: false,
    total: 0,
    drawn: 0,
    skipped: 0,
    failed: [],
    ms: 0,
  };
  if (options.isDone()) return result;
  const log = options.log ?? (() => {});
  if (!await ffmpegAvailable()) {
    log(
      "thumbnails: ffmpeg is not installed, so the thumbnail migration " +
        "will run on a later start; grids draw full-size files until then",
    );
    return result;
  }
  const work = options.stored.filter((path) => thumbnailKind(path) !== null);
  result.ran = true;
  result.total = work.length;
  if (work.length > 0) {
    log(`thumbnails: migrating ${work.length} images and videos…`);
  }

  const concurrency = Math.max(
    1,
    options.concurrency ??
      Math.min(8, Math.max(2, (navigator.hardwareConcurrency ?? 4) - 1)),
  );
  let next = 0;
  let done = 0;
  let lastLog = Date.now();
  const worker = async () => {
    while (next < work.length) {
      const stored = work[next++]!;
      try {
        const destination = thumbnailPath(options.paths, stored);
        if (await exists(destination)) {
          result.skipped++;
        } else if (
          await draw(diskPath(options.paths, stored), destination) !== null
        ) {
          result.drawn++;
        } else {
          result.failed.push(stored);
        }
      } catch {
        result.failed.push(stored);
      }
      done++;
      if (Date.now() - lastLog >= 5000) {
        lastLog = Date.now();
        log(
          `thumbnails: ${done}/${work.length} ` +
            `(${Math.floor((done / work.length) * 100)}%)`,
        );
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));

  // Thumbnails of any other size (or from before sizes were a folder) are
  // never served again: gone, once this size is complete.
  await removeOtherSizes(options.paths);
  options.markDone();
  result.ms = Date.now() - started;
  if (work.length > 0) {
    log(
      `thumbnails: migrated ${work.length} in ${
        (result.ms / 1000).toFixed(1)
      }s — ${result.drawn} drawn, ${result.skipped} already there, ` +
        `${result.failed.length} could not be drawn`,
    );
  }
  for (const stored of result.failed.slice(0, 20)) {
    log(`thumbnails: could not draw ${stored}`);
  }
  if (result.failed.length > 20) {
    log(`thumbnails: …and ${result.failed.length - 20} more`);
  }
  return result;
}

/** Everything under `thumbnails/` that is not the current size's folder. */
async function removeOtherSizes(paths: DataPaths): Promise<void> {
  const keep = String(THUMB_EDGE);
  let entries: Deno.DirEntry[];
  try {
    entries = await Array.fromAsync(Deno.readDir(paths.thumbnails));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  for (const entry of entries) {
    if (entry.name === keep) continue;
    await Deno.remove(join(paths.thumbnails, entry.name), { recursive: true })
      .catch(() => {});
  }
}

/**
 * Anything newer than this is left alone by {@link pruneThumbnails}: a job
 * draws its thumbnail before its output's row is written, and a reindex
 * running meanwhile must not take that for an orphan.
 */
const PRUNE_GRACE_MS = 10 * 60 * 1000;

/**
 * Delete every thumbnail whose media has no row, and the folders that leaves
 * empty (§3.2). Run by `reindex`, which is where rows for files deleted
 * outside the app — in a file manager — are dropped; nothing else would ever
 * remove their thumbnails, and over years they would only accumulate.
 *
 * `known` is every stored path the database still names: live outputs,
 * outputs inside their undo window (a restore needs its thumbnail), and
 * samples. Files of another format in this folder are orphans too.
 */
export async function pruneThumbnails(
  paths: DataPaths,
  known: Set<string>,
  now = Date.now(),
): Promise<number> {
  let removed = 0;
  const walk = async (dir: string, relative: string[]): Promise<boolean> => {
    let empty = true;
    let entries: Deno.DirEntry[];
    try {
      entries = await Array.fromAsync(Deno.readDir(dir));
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return false;
      throw error;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory) {
        if (await walk(path, [...relative, entry.name])) {
          await Deno.remove(path).catch(() => {});
        } else {
          empty = false;
        }
        continue;
      }
      const name = [...relative, entry.name].join("/");
      const stored = name.endsWith(THUMB_SUFFIX)
        ? name.slice(0, -THUMB_SUFFIX.length)
        : null;
      if (stored !== null && known.has(stored)) {
        empty = false;
        continue;
      }
      const stat = await Deno.stat(path).catch(() => null);
      if (stat && now - (stat.mtime?.getTime() ?? 0) < PRUNE_GRACE_MS) {
        empty = false;
        continue;
      }
      await Deno.remove(path).catch(() => {});
      removed++;
    }
    return empty;
  };
  await walk(thumbnailRoot(paths), []);
  return removed;
}
