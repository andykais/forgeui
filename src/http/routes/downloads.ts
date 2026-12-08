import { QueueError } from "../../downloads/queue.ts";
import { badRequest, error, json, readJson } from "../json.ts";
import type { AppContext, Route } from "../server.ts";

/**
 * The download queue (DESIGN-DOWNLOAD-QUEUE §5.1). These edit the list and
 * read what `forge models --queue` recorded; none of them downloads
 * anything, starts a run or stops one.
 */
export function downloadRoutes(ctx: AppContext): Route[] {
  const downloads = ctx.downloads;
  const refused = (cause: unknown) => {
    if (cause instanceof QueueError) {
      return error(
        cause.status,
        cause.status === 404
          ? "not_found"
          : cause.status === 409
          ? "running"
          : "bad_request",
        cause.message,
      );
    }
    throw cause;
  };
  /** After a change: the answer, and the same list to every other page. */
  const after = async <T>(work: () => Promise<T>, status = 200) => {
    try {
      const body = await work();
      await downloads.changed();
      return json(body, { status });
    } catch (cause) {
      return refused(cause);
    }
  };

  return [
    {
      method: "GET",
      path: "/api/downloads",
      handler: async () => json(await downloads.list()),
    },
    {
      method: "POST",
      path: "/api/downloads",
      handler: async (req) => {
        const body = await readJson(req) as {
          urls?: unknown;
          at?: unknown;
        };
        const urls = typeof body.urls === "string"
          ? body.urls
          : Array.isArray(body.urls) &&
              body.urls.every((url) => typeof url === "string")
          ? body.urls as string[]
          : null;
        if (urls === null) {
          return badRequest("urls: a list of links, or text with one a line");
        }
        if (
          body.at !== undefined && body.at !== "top" && body.at !== "bottom"
        ) {
          return badRequest('at: "top" or "bottom"');
        }
        const at = body.at === "top" ? "top" : "bottom";
        return after(async () => {
          const result = await downloads.queue.add(urls, at);
          return {
            added: result.added.map((entry) => downloads.view(entry)),
            duplicates: result.duplicates,
            invalid: result.invalid,
          };
        }, 201);
      },
    },
    {
      method: "GET",
      path: "/api/downloads/:id",
      handler: async (_req, { params }) => {
        try {
          const entry = await downloads.queue.get(params.id!);
          if (entry === null) throw new QueueError("no such entry", 404);
          return json(downloads.view(entry));
        } catch (cause) {
          return refused(cause);
        }
      },
    },
    {
      method: "PATCH",
      path: "/api/downloads/:id",
      handler: async (req, { params }) => {
        const body = await readJson(req) as {
          top?: unknown;
          before?: unknown;
          after?: unknown;
          requeue?: unknown;
        };
        const id = params.id!;
        if (body.requeue === true) {
          return after(async () =>
            downloads.view(await downloads.queue.requeue(id))
          );
        }
        const to = body.top === true
          ? { top: true as const }
          : typeof body.before === "string"
          ? { before: body.before }
          : typeof body.after === "string"
          ? { after: body.after }
          : null;
        if (to === null) {
          return badRequest(
            "say what to do: top: true, before or after an entry's id, or " +
              "requeue: true",
          );
        }
        return after(async () =>
          downloads.view(await downloads.queue.move(id, to))
        );
      },
    },
    {
      method: "DELETE",
      path: "/api/downloads/:id",
      handler: async (_req, { params }) => {
        try {
          await downloads.queue.remove(params.id!);
          await downloads.changed();
          return new Response(null, { status: 204 });
        } catch (cause) {
          return refused(cause);
        }
      },
    },
    {
      method: "GET",
      path: "/api/downloads/:id/runs",
      handler: async (_req, { params }) => {
        try {
          if ((await downloads.queue.get(params.id!)) === null) {
            throw new QueueError("no such entry", 404);
          }
          return json({ runs: await downloads.queue.runs(params.id!) });
        } catch (cause) {
          return refused(cause);
        }
      },
    },
    {
      method: "GET",
      path: "/api/downloads/:id/runs/:run/log",
      handler: async (_req, { params, url }) => {
        const from = Number(url.searchParams.get("from") ?? "0");
        if (!Number.isInteger(from) || from < 0) {
          return badRequest("from: a byte offset");
        }
        try {
          return json(
            await downloads.queue.log(params.id!, params.run!, from),
          );
        } catch (cause) {
          return refused(cause);
        }
      },
    },
  ];
}
