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
 * Everything is best-effort, like the waveforms: a machine without ffmpeg
 * draws the full-size file instead, it does not lose the tile.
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

/**
 * At most this many ffmpeg processes at once, across the completion hook,
 * the backfill and the route. A grid scrolled into view asks for dozens at
 * a time; each is a few tens of milliseconds of one core, and a queue keeps
 * that from turning into dozens of processes fighting a running generation.
 */
const CONCURRENCY = 2;
let running = 0;
const waiting: (() => void)[] = [];

async function slot<T>(work: () => Promise<T>): Promise<T> {
  if (running >= CONCURRENCY) {
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
  running++;
  try {
    return await work();
  } finally {
    running--;
    waiting.shift()?.();
  }
}

/** One draw per file, however many requests ask for it at once. */
const inFlight = new Map<string, Promise<string | null>>();

async function exists(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

/**
 * The thumbnail of a stored media path, drawing it if it is not there yet.
 * Resolves to the file on disk, or null when there is none to be had: sound,
 * a missing source, no ffmpeg, or a file ffmpeg will not read.
 */
export function ensureThumbnail(
  paths: DataPaths,
  stored: string,
): Promise<string | null> {
  if (thumbnailKind(stored) === null) return Promise.resolve(null);
  const destination = thumbnailPath(paths, stored);
  const pending = inFlight.get(destination);
  if (pending) return pending;
  const work = draw(diskPath(paths, stored), destination).finally(() => {
    inFlight.delete(destination);
  });
  inFlight.set(destination, work);
  return work;
}

async function draw(
  source: string,
  destination: string,
): Promise<string | null> {
  if (await exists(destination)) return destination;
  if (!await exists(source)) return null;
  if (!await ffmpegAvailable()) return null;
  return await slot(async () => {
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
  });
}

/**
 * Best-effort, for the places that make media: a thumbnail that could not be
 * drawn now is drawn on first request, or by the next boot's backfill.
 */
export async function writeThumbnail(
  paths: DataPaths,
  stored: string,
): Promise<void> {
  try {
    await ensureThumbnail(paths, stored);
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
 * Every image and video made before thumbnails existed, drawn once (§3).
 * Nothing in the database changes, so this is a walk rather than a schema
 * migration: a file that already has its thumbnail costs one `stat`, and the
 * same walk on a later boot picks up anything that failed or was deleted.
 * One at a time, yielding between files, because the server is answering
 * meanwhile and a running generation wants the CPU more than a cache does.
 */
export async function backfillThumbnails(
  paths: DataPaths,
  stored: Iterable<string>,
): Promise<{ drawn: number; failed: number }> {
  const done = { drawn: 0, failed: 0 };
  if (!await ffmpegAvailable()) return done;
  for (const path of stored) {
    if (thumbnailKind(path) === null) continue;
    let destination: string;
    try {
      destination = thumbnailPath(paths, path);
    } catch {
      continue;
    }
    if (await exists(destination)) continue;
    const drawn = await ensureThumbnail(paths, path).catch(() => null);
    if (drawn) done.drawn++;
    else done.failed++;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return done;
}
