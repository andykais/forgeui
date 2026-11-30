import { dirname, extname, join } from "@std/path";
import { type DataPaths, diskPath } from "../config/paths.ts";
import { ffmpegAvailable } from "./audio.ts";
import { scaleFilter } from "./resize.ts";

/**
 * The small picture every image and video is drawn by in a grid (§3, §11.5).
 *
 * A 500px WebP on the longer side, written once and kept under
 * `<appdata>/thumbnails/`, at the media's stored path plus `.webp`:
 * `outputs/2026/11/30/01J-0.png` → `thumbnails/outputs/2026/11/30/01J-0.png.webp`.
 * Appending rather than replacing the extension keeps `a.png` and `a.mp4`
 * from sharing one.
 *
 * It is a cache of the media, never a record: nothing in `app.db` or a
 * sidecar names it, the path is derived from the media's, and deleting the
 * folder only costs the time to draw them again. That is also why it sits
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

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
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
  return join(paths.thumbnails, ...normalized.split("/")) + THUMB_SUFFIX;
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
 * The name `file_migrations` records the thumbnail migration under. A later
 * change to how thumbnails are drawn (another size, another format) is a new
 * name, which runs the migration again over every file.
 */
export const THUMBNAIL_MIGRATION = "thumbnails-500-webp";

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
