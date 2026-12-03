import { assertEquals } from "@std/assert";
import { THUMB_EDGE } from "../../src/media/thumbnail.ts";
import {
  THUMB_EDGE as CLIENT_THUMB_EDGE,
  thumbnailUrl,
} from "../../src/frontend/src/lib/media.ts";

/**
 * The size is in the thumbnail's URL (`/api/thumbnails/500/…`), and the
 * browser keeps what it fetched there for a year (§3.2). The client builds
 * the URL and the server draws the files, each from its own constant; if
 * they ever differ, every tile asks for a size that does not exist and falls
 * back to the full-size file — the slow Models page all over again.
 */
Deno.test("the client asks for thumbnails at the size the server draws", () => {
  assertEquals(CLIENT_THUMB_EDGE, THUMB_EDGE);
  assertEquals(
    thumbnailUrl("/api/media/outputs/2026/09/13/01J-0.png"),
    `/api/thumbnails/${THUMB_EDGE}/outputs/2026/09/13/01J-0.png`,
  );
});
