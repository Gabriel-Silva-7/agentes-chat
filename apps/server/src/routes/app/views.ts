import {
  billingHold,
  desktopStatus,
  finishHandoff,
  type HandoffDeps,
  markViewControl,
  mintBillingLink,
  NotFoundError,
  openSurfaceView,
  SURFACE_VIEW_KINDS,
  startTakeover,
  surfaceViewInfo,
  surfaceViewSession,
  viewBoard,
  viewPlan,
  viewTask,
} from "@agenteschat/engine";
import { createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { requestLimitIp } from "../../http/client-ip";
import { apiError, errorResponse } from "../../http/errors";
import { BrowserHandoff } from "./browser";
import { type AppDeps, body, createAppRouter, errors, json } from "./context";
import { DesktopStatus } from "./desktop";

const tags = ["Views"];

// A mobile carrier puts many phones behind one address, so each limit leaves room for all of their pages. They stop
// a flood: a token or a secret is 32 random bytes, which no number of tries guesses.
const OPENS_PER_IP = { limit: 300, windowMs: 10 * 60_000 };
/** A screen's page alone reads its state 120 times in this window. */
const READS_PER_IP = { limit: 12_000, windowMs: 10 * 60_000 };

const Status = z.enum(["todo", "in_progress", "in_review", "done", "canceled"]);
const Secret = z.string().regex(/^[A-Za-z0-9_-]{20,200}$/);

const View = z
  .object({
    kind: z.enum(SURFACE_VIEW_KINDS),
    control: z.boolean().openapi({ description: "A screen's page whose person took control on it." }),
    orgId: z.uuid(),
    orgName: z.string(),
    title: z.string().openapi({ description: "The view's name, in the person's language." }),
    agentId: z.uuid().nullable().openapi({ description: "The agent whose screen it shows." }),
    agentName: z.string().nullable(),
    taskId: z.uuid().nullable().openapi({ description: "The task it shows." }),
    expiresAt: z.string().openapi({ description: "When the page closes." }),
    closesInMs: z
      .number()
      .int()
      .openapi({ description: "The same, as milliseconds from this answer: a phone's own clock may be wrong." }),
    locale: z.string().openapi({ description: "The person's language: the page is written in it." }),
    surface: z.string().openapi({ description: "The outside chat's name." }),
  })
  .openapi("SurfaceView");

const Actor = z.object({
  type: z.enum(["person", "agent"]),
  id: z.string(),
  name: z.string(),
  appearance: z.object({ color: z.string(), eyes: z.string(), accessory: z.string() }).nullable(),
});

const BoardTask = z.object({
  id: z.uuid(),
  number: z.number().int(),
  title: z.string(),
  status: Status,
  columnId: z.uuid().nullable(),
  boardRank: z.number(),
  priority: z.enum(["low", "normal", "high"]),
  assignees: z.array(Actor),
  working: z.boolean().openapi({ description: "An agent works on it now." }),
  blocked: z.boolean(),
});

const Board = z
  .object({
    columns: z.array(z.object({ id: z.uuid(), stage: Status, name: z.string().nullable() })),
    tasks: z.array(BoardTask),
  })
  .openapi("SurfaceViewBoard");

const Task = BoardTask.extend({
  description: z.string(),
  dueDate: z.string().nullable(),
  criteria: z.array(z.object({ text: z.string(), done: z.boolean() })),
  work: z
    .object({
      agent: Actor.nullable(),
      state: z.enum(["running", "waiting_approval", "waiting_input", "stalled"]),
      since: z.string(),
      steps: z.array(
        z.object({
          tool: z.string(),
          detail: z.string().optional(),
          at: z.string(),
          outcome: z.enum(["refused", "waiting"]).optional(),
        }),
      ),
      reason: z.enum(["failed", "canceled", "budget"]).optional(),
    })
    .nullable(),
  activity: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(["comment", "event"]),
      text: z.string(),
      textCode: z.string().optional(),
      textParams: z.record(z.string(), z.string()).optional(),
      auto: z.boolean().optional(),
      createdAt: z.string(),
      author: Actor.nullable(),
      assignee: Actor.nullable(),
    }),
  ),
  files: z.array(z.object({ id: z.uuid(), title: z.string() })),
  messages: z.array(z.object({ id: z.uuid(), author: Actor.nullable(), body: z.string(), createdAt: z.string() })),
}).openapi("SurfaceViewTask");

const Plan = z
  .object({
    orgName: z.string(),
    held: z.boolean().openapi({
      description: "The workspace still waits for its plan. Back from paying, the page checks again until it doesn't.",
    }),
    surface: z.string().openapi({ description: "The outside chat's name." }),
    backUrl: z.string().openapi({ description: "Opens the outside chat with nothing typed." }),
  })
  .openapi("SurfaceViewPlan");

const Screen = z
  .object({
    me: z.string().openapi({ description: "The person the page is for, to tell their control from someone else's." }),
    status: DesktopStatus,
  })
  .openapi("SurfaceViewScreen");

const gone = errorResponse(
  "The link or the page ran out, or its person lost what it shows (`view.gone`): one answer for each",
);
const session = { security: [{ viewSession: [] }] };

/** The page's secret, from `Authorization: Bearer`. No cookie carries it: a chat app's browser may keep none. */
export function viewSecret(headers: Headers): string | null {
  const value = headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]{20,200})$/)?.[1];
  return value ?? null;
}

/**
 * Pages opened from a link in the outside chat (ADR 0187 §12): public, with no sign-in. `POST /view/open` trades the
 * link's token for a secret the page keeps in its tab and sends as a bearer; every other route reads only what
 * that page's view shows, as the linked person, by the app's own rules checked again on each call.
 */
export function viewRoutes(deps: AppDeps) {
  const { db, adapters } = deps;
  const app = createAppRouter(deps);
  const handoffDeps: HandoffDeps = deps.extras?.browserLive?.handoffDeps ?? { db, pubsub: adapters.pubsub };
  const desktopDeps = () => ({ db, hub: deps.extras?.sandbox?.machines?.hub, streams: deps.extras?.streams });

  const limited = async (c: Context, key: string, limit: { limit: number; windowMs: number }) => {
    const ip = requestLimitIp(c.req.raw.headers, deps.config.TRUSTED_PROXIES);
    return !(await adapters.rateLimiter.consume(`${key}:${ip}`, limit)).allowed;
  };
  const slowDown = (c: Context) => apiError(c, 429, "rate_limited", "Too many requests. Try again later.");
  /** The secret of a page's call, or the answer that it has none. */
  const secretOf = (c: Context) => {
    const secret = viewSecret(c.req.raw.headers);
    if (!secret) throw new NotFoundError("This link ran out. Ask for a new one in the chat.", "view.gone");
    return secret;
  };

  app.use("/view/*", async (c, next) => {
    // Nothing a page reads is kept by a browser or a proxy, and its address is never passed on.
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    if (c.req.path.endsWith("/view/open")) return next();
    return (await limited(c, "view", READS_PER_IP)) ? slowDown(c) : next();
  });

  app.openapi(
    createRoute({
      method: "post",
      path: "/view/open",
      tags,
      summary: "Trade a view link's token for the page's session",
      description:
        "Public. The token is the part of the link after `#t=`, which a browser never sends by itself: only the page posts it, so a chat app's link preview, which only fetches the address, opens nothing. A link to a board or a task opens as often as needed for 48 hours from being sent, and each page's session ends with its link. At most 20 of a link's pages stay open at once: one more open ends its oldest. A link to a screen, whose page can take control, or to a plan, which moves money, opens once, within 10 minutes of being sent: a second try answers 409 `view.opened`, and its page stays usable 30 minutes. The page keeps `session` in its tab's own storage. 300 tries per 10 minutes per IP address.",
      request: { body: body(z.object({ token: Secret })) },
      responses: {
        ...errors,
        200: json(z.object({ session: z.string(), view: View }).openapi("SurfaceViewOpened")),
        404: gone,
        409: errorResponse("Opened before (`view.opened`)"),
        429: errorResponse("Too many tries (`rate_limited`)"),
      },
    }),
    async (c) => {
      if (await limited(c, "view-open", OPENS_PER_IP)) return slowDown(c);
      return c.json(await openSurfaceView(db, c.req.valid("json").token), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/view/me",
      tags,
      ...session,
      summary: "What the page shows around its view: the workspace, the view's name, when it closes",
      responses: { ...errors, 200: json(View), 404: gone },
    }),
    async (c) => c.json(await surfaceViewInfo(db, secretOf(c)), 200),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/view/board",
      tags,
      ...session,
      summary: "The board of the workspace's tasks, as the person sees it in the app",
      responses: { ...errors, 200: json(Board), 404: gone },
    }),
    async (c) => c.json(await viewBoard(db, await surfaceViewSession(db, secretOf(c))), 200),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/view/tasks/{taskId}",
      tags,
      ...session,
      summary: "One task: its state, what was done, its files and the end of its conversation",
      description:
        "A task's page reads its own task. A board's page reads any task the person sees (a tap on its card).",
      request: { params: z.object({ taskId: z.uuid() }) },
      responses: { ...errors, 200: json(Task), 404: gone },
    }),
    async (c) => {
      const { taskId } = c.req.valid("param");
      return c.json(await viewTask(db, await surfaceViewSession(db, secretOf(c)), taskId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/view/plan",
      tags,
      ...session,
      summary: "A plan view's workspace, and whether it still waits for its plan",
      responses: { ...errors, 200: json(Plan), 404: gone },
    }),
    async (c) => c.json(await viewPlan(db, await surfaceViewSession(db, secretOf(c))), 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/view/billing-link",
      tags,
      ...session,
      summary: "From a plan view: the signed link to the billing service's page, where the plan is chosen and paid for",
      description:
        "The same link as `POST /organizations/{orgId}/billing-link`, as the linked person, for 5 minutes and once. The billing service sends the person back to `/v`, where this tab's session says the payment arrived. 404 `billing.off` when this server has no billing service; 409 `billing.not_held` once the workspace has its plan.",
      request: { body: body(z.object({})) },
      responses: {
        ...errors,
        200: json(z.object({ url: z.string() })),
        404: errorResponse("`view.gone`, or `billing.off`: this server has no billing service"),
        409: errorResponse("The workspace has its plan already (`billing.not_held`)"),
      },
    }),
    async (c) => {
      const view = await surfaceViewSession(db, secretOf(c));
      if (view.kind !== "plan") return apiError(c, 403, "view.not_allowed", "This page shows no plan");
      const { BILLING_URL, BILLING_LINK_SECRET } = deps.config;
      if (!BILLING_URL || !BILLING_LINK_SECRET)
        return apiError(c, 404, "billing.off", "This server has no billing service");
      if ((await billingHold(db, view.orgId)) === null)
        return apiError(c, 409, "billing.not_held", "This workspace has its plan already");
      const link = await mintBillingLink(db, {
        secret: BILLING_LINK_SECRET,
        baseUrl: BILLING_URL,
        userId: view.userId,
        orgId: view.orgId,
        from: "surface",
      });
      return c.json({ url: link.url }, 200);
    },
  );

  /** A screen page's session, or 403 `view.not_allowed` for any other page. */
  const screenOf = async (c: Context) => {
    const view = await surfaceViewSession(db, secretOf(c));
    return view.kind === "screen" ? view : null;
  };
  const notAScreen = (c: Context) => apiError(c, 403, "view.not_allowed", "This page shows no screen");

  app.openapi(
    createRoute({
      method: "get",
      path: "/view/screen",
      tags,
      ...session,
      summary: "The agent's screen as the person may see it: whether it shows, who is in control, what they may do",
      description:
        "The live picture is the `/api/desktop` socket, opened with the page's secret as its second subprotocol after `agentes.view`.",
      responses: { ...errors, 200: json(Screen), 404: gone },
    }),
    async (c) => {
      const view = await screenOf(c);
      if (!view) return notAScreen(c);
      const status = await desktopStatus(desktopDeps(), view.userId, view.orgId, view.targetId);
      return c.json({ me: view.userId, status }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/view/screen/takeover",
      tags,
      ...session,
      summary: "Take control of the agent's screen from its page",
      description:
        "By the app's own rule of who may drive that computer, as the linked person. The page then closes 15 minutes from now at the latest.",
      request: { body: body(z.object({})) },
      responses: { ...errors, 200: json(z.object({ handoff: BrowserHandoff, view: View })), 404: gone },
    }),
    async (c) => {
      const view = await screenOf(c);
      if (!view) return notAScreen(c);
      const handoff = await startTakeover(handoffDeps, view.userId, view.orgId, view.targetId, null, "desktop");
      return c.json({ handoff, view: await markViewControl(db, secretOf(c)) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/view/screen/done",
      tags,
      ...session,
      summary: "Hand the agent's screen back: it reads the screen again and goes on",
      request: { body: body(z.object({})) },
      responses: { ...errors, 200: json(z.object({ handoff: BrowserHandoff.nullable() })), 404: gone },
    }),
    async (c) => {
      const view = await screenOf(c);
      if (!view) return notAScreen(c);
      const open = (await desktopStatus(desktopDeps(), view.userId, view.orgId, view.targetId)).handoff;
      // Only their own: someone else's control, or none, leaves nothing to hand back.
      if (!open || open.controllerUserId !== view.userId) return c.json({ handoff: null }, 200);
      const handoff = await finishHandoff(handoffDeps, view.userId, view.orgId, open.id, { result: "done" });
      return c.json({ handoff }, 200);
    },
  );

  return app;
}
