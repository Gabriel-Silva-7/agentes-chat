import { pushLocale, WATCH_NOW_MAX, WATCH_TEAM_MAX, watchSnapshotOf } from "@agenteschat/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { type AppDeps, createAppRouter, errors, json, requireSession, security } from "./context";

const Look = z.object({
  color: z.string().openapi({ description: 'A preset ("sky", "violet"…) or a custom "#rrggbb".' }),
  eyes: z.string().openapi({ description: 'Its eye style ("round", "dots", "wide", "happy", "sleepy").' }),
});

const WatchItem = z
  .object({
    kind: z.enum(["working", "paused", "approval", "question", "secret"]).openapi({
      description: "Work the person is behind (`paused`: waiting for a limit to reset), or a request waiting on them.",
    }),
    agentId: z.uuid(),
    agentName: z.string(),
    orgId: z.uuid(),
    where: z.string().openapi({ description: '"#channel", or the workspace\'s name.' }),
    channelId: z.uuid().nullable(),
    threadId: z.uuid().nullable(),
    messageId: z.uuid().nullable(),
    since: z.number().openapi({ description: "Since when, ms since the epoch." }),
    resumesAt: z.number().nullable(),
    line: z.string().openapi({ description: "The agent's line, in the person's language." }),
    look: Look,
    approval: z
      .object({ id: z.uuid(), title: z.string(), why: z.string(), expiresAt: z.number() })
      .nullable()
      .openapi({ description: "An approval to decide (`POST …/approvals/{id}/approve` or `refuse`)." }),
  })
  .openapi("WatchItem");

const WatchAgent = z
  .object({
    id: z.uuid(),
    orgId: z.uuid(),
    name: z.string(),
    role: z.string(),
    look: Look,
    presence: z.enum(["online", "busy", "away", "out", "offline"]),
    working: z.boolean(),
    line: z.string().nullable(),
    activeAt: z.number().nullable(),
  })
  .openapi("WatchAgent");

/**
 * The Apple Watch app's one read (ADR 0279): what waits on the person and the work they are behind in every workspace
 * (the Live Activity's list), and the agents they can talk to. Everything else it does goes through the routes the
 * phone uses: deciding an approval, opening a conversation with an agent and posting to it.
 */
export function watchRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  app.use("/watch", requireSession(deps.auth));

  app.openapi(
    createRoute({
      method: "get",
      path: "/watch",
      tags: ["Watch"],
      security,
      summary: "What your Apple Watch shows: requests waiting on you, your agents at work and who you can talk to",
      description: `In every workspace you read, worded in the request's \`Accept-Language\`: up to ${WATCH_NOW_MAX} requests and works (requests first, one per agent, as the Live Activity), and up to ${WATCH_TEAM_MAX} agents per workspace you can talk to, at work first.`,
      responses: {
        200: json(
          z.object({
            v: z.literal(1),
            at: z.number(),
            now: z.array(WatchItem),
            team: z.array(WatchAgent),
            orgs: z.array(z.object({ id: z.uuid(), name: z.string() })),
          }),
        ),
        ...errors,
      },
    }),
    async (c) => {
      const locale = pushLocale(...(c.req.header("accept-language") ?? "").split(",").map((t) => t.split(";")[0]));
      return c.json(await watchSnapshotOf(deps.db, c.get("user").id, locale), 200);
    },
  );

  return app;
}
