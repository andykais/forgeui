/**
 * What a media URL is, when nothing else says.
 *
 * A thumbnail is often just a path — a model's `thumb_url`, a sample's media —
 * with no `kind` beside it, and pointing an `<img>` at an mp4 draws the
 * browser's broken-image outline rather than the video. The extension is what
 * the server filed it under (`jobs/completion.ts`), so it is the same answer
 * read from the other end.
 */
const VIDEO_EXTENSIONS = [".mp4", ".webm", ".mkv", ".mov"];
const AUDIO_EXTENSIONS = [".flac", ".mp3", ".opus", ".wav", ".ogg", ".m4a"];

export function isVideoUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  // Query and fragment are ours (`#t=` seeks a poster frame), not the name.
  const path = url.split(/[?#]/)[0] ?? "";
  const dot = path.lastIndexOf(".");
  if (dot < 0) return false;
  return VIDEO_EXTENSIONS.includes(path.slice(dot).toLowerCase());
}

/** The same question for sound: what a `<audio>` should be pointed at. */
export function isAudioUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  const path = url.split(/[?#]/)[0] ?? "";
  const dot = path.lastIndexOf(".");
  if (dot < 0) return false;
  return AUDIO_EXTENSIONS.includes(path.slice(dot).toLowerCase());
}

/**
 * The picture that stands in for a sound file.
 *
 * ffmpeg draws one PNG per audio file at completion, named by convention
 * beside the media (`src/media/audio.ts`), so the URL is derivable wherever
 * the media URL is known. That matters for every small thumbnail whose
 * caller has a path and nothing else — a workflow's last run, a model tile,
 * a lineage node — which would otherwise point an `<img>` at a `.flac` and
 * draw the browser's broken-image outline.
 */
export const WAVEFORM_SUFFIX = ".waveform.png";

export function waveformUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  return url.endsWith(WAVEFORM_SUFFIX) ? url : `${url}${WAVEFORM_SUFFIX}`;
}

/**
 * The longer side of a thumbnail, in pixels. It must equal the server's
 * `THUMB_EDGE` (`src/media/thumbnail.ts`), and a Deno test holds the two
 * together (`tests/unit/thumbnail_url_test.ts`).
 */
export const THUMB_EDGE = 500;

/**
 * The 500px WebP that stands in for an image or video in a grid (§3.2,
 * §11.5).
 *
 * Derived from the media URL, as the waveform is, so no API shape has to
 * carry a second path: `/api/media/outputs/…/01J-0.png` →
 * `/api/thumbnails/500/outputs/…/01J-0.png`, the same layout as the folder
 * it is served from. The server never draws on request — completion, a new
 * sample and the boot migration do — and answers 404 for one it has not
 * drawn, which `MediaThumb` falls back from.
 *
 * The browser keeps a thumbnail for a year without asking again, which is
 * safe because the URL names everything that decides the picture: the
 * media's path, which never holds other bytes, the size, and the format
 * (the server's `.webp`). Another size is another URL, so nothing stale is
 * ever shown under it. Null for sound (its picture is the waveform) and for
 * anything that is not one of the app's media URLs.
 */
const MEDIA_PREFIX = "/api/media/";
const IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"];

export function thumbnailUrl(url: string | null | undefined): string | null {
  if (!url || !url.startsWith(MEDIA_PREFIX)) return null;
  const path = url.split(/[?#]/)[0] ?? "";
  const dot = path.lastIndexOf(".");
  if (dot < 0) return null;
  const ext = path.slice(dot).toLowerCase();
  if (!IMAGE_EXTENSIONS.includes(ext) && !VIDEO_EXTENSIONS.includes(ext)) {
    return null;
  }
  return `/api/thumbnails/${THUMB_EDGE}/${path.slice(MEDIA_PREFIX.length)}`;
}

/**
 * A video element shows nothing until it has decoded a frame, and
 * `preload="metadata"` alone often leaves a black plate. Seeking a fraction
 * of a second in gives the browser a frame to paint, which is what makes a
 * still thumbnail out of a video.
 */
export function posterFrame(url: string): string {
  return url.includes("#") ? url : `${url}#t=0.1`;
}

/**
 * A value that is a file in the content-addressed input store (§9), and the
 * URL it is served from.
 *
 * An `image` param holds `<sha256>.<ext>` and nothing else does, so the shape
 * of the value is enough to recognise one — the same test the server applies
 * when it decides what to upload (`INPUT_FILENAME` in `inputs/store.ts`, which
 * this must name the same extensions as). That matters where the manifest is
 * not to hand: the metadata sidebar has an output's params but not the types
 * behind them, and a 64-character hash is no use to anybody as a line of text.
 */
const INPUT_FILENAME =
  /^([0-9a-f]{64})\.(png|jpe?g|webp|wav|flac|mp3|opus|ogg|m4a|mp4|mov|webm|mkv)$/;

export function inputMediaUrl(value: unknown): string | null {
  if (typeof value !== "string" || !INPUT_FILENAME.test(value)) return null;
  return `/api/media/inputs/${value.slice(0, 2)}/${value}`;
}
