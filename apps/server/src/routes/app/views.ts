import { and, eq, isNull, schema } from "@agenteschat/db";
import {
  answerViewSecret,
  beginViewSignIn,
  billingHold,
  CONNECTOR_CATALOG,
  completeOAuth,
  connectCustomServer,
  connectorListing,
  createCredential,
  createDatabaseConnection,
  decideViewApproval,
  declineViewSecret,
  desktopStatus,
  finishConnectView,
  finishHandoff,
  type HandoffDeps,
  isViewReturn,
  markViewControl,
  mcpPreset,
  memoryJudging,
  mintBillingLink,
  NotFoundError,
  offersCatalog,
  openSurfaceView,
  peekOAuthState,
  SURFACE_VIEW_KINDS,
  type SurfaceViewSession,
  saveViewSecret,
  signsInByOAuth,
  startComposioConnect,
  startOAuth,
  startTakeover,
  surfaceViewInfo,
  surfaceViewSession,
  updateViewSession,
  ValidationError,
  VIEW_OAUTH_RETURN,
  VIEW_SIGN_IN_KINDS,
  viewApprovalPage,
  viewBoard,
  viewConnectAiPage,
  viewConnectPage,
  viewPlan,
  viewSecretPage,
  viewSignInCode,
  viewSignInStatus,
  viewTask,
} from "@agenteschat/engine";
import { PROVIDERS } from "@agenteschat/providers";
import { createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { requestLimitIp } from "../../http/client-ip";
import { apiError, errorResponse } from "../../http/errors";
import { Approval } from "./approvals";
import { BrowserHandoff } from "./browser";
import { afterOAuthConnected, customDepsOf } from "./connectors-custom";
import { type AppDeps, body, createAppRouter, errors, json, keyTester, noContent } from "./context";
import { DbTestError, databaseDepsOf } from "./databases";
import { DesktopStatus } from "./desktop";
import { AccountLogin, AccountLoginStatus } from "./machine-accounts";
import { mailDepsOf } from "./mail";
import { ProviderId } from "./schemas";
import { SecretBox, SecretRequest } from "./secrets";
import { SecretToVaultInput, vaultCall, vaultDepsOf } from "./vault";

const tags = ["Views"];

// A mobile carrier puts many phones behind one address, so each limit leaves room for all of their pages. They stop
// a flood: a token or a secret is 32 random bytes, which no number of tries guesses.
const OPENS_PER_IP = { limit: 300, windowMs: 10 * 60_000 };
/** A screen's page alone reads its state 120 times in this window. */
const READS_PER_IP = { limit: 12_000, windowMs: 10 * 60_000 };
/** A secret view's page sends once: this leaves room for a carrier's many phones, never for guessing. */
const SECRETS_PER_IP = { limit: 30, windowMs: 10 * 60_000 };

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

const SecretPage = z
  .object({
    draft: z
      .object({
        kind: z.enum(["login", "key"]),
        title: z.string(),
        website: z.string().nullable(),
        username: z.string().nullable(),
        keyName: z.string().nullable(),
        scope: z.enum(["personal", "team"]),
        canTeam: z.boolean().openapi({ description: "The person may keep it as the team's." }),
        agents: z.array(z.string()).openapi({ description: "The agents that may use it, by name." }),
        replaces: z.object({ personal: z.boolean(), team: z.boolean() }).openapi({
          description: "Per scope: saving there replaces a value already in the Vault, whose access stays as it is.",
        }),
      })
      .nullable()
      .openapi({ description: "Saving to the Vault: what is kept. Null on a page that answers an agent's request." }),
    request: SecretRequest.nullable().openapi({ description: "The agent's request the page answers." }),
    agent: z.string().nullable().openapi({ description: "The agent that asked, by name." }),
    surface: z.string().openapi({ description: "The outside chat's name." }),
    backUrl: z.string().openapi({ description: "Opens the outside chat with nothing typed." }),
  })
  .openapi("SurfaceViewSecret");

const BackFields = {
  surface: z.string().openapi({ description: "The outside chat's name." }),
  backUrl: z.string().openapi({ description: "Opens the outside chat with nothing typed." }),
};

const ConnectAiPage = z
  .object({
    what: z
      .enum(["claude", "chatgpt", "api_key"])
      .nullable()
      .openapi({ description: "The way offered first; null: any." }),
    provider: z.string().nullable().openapi({ description: "With `api_key`: whose key was offered." }),
    canKey: z.boolean().openapi({ description: "The person may add the workspace's API key (`manage_credentials`)." }),
    agents: z.array(z.string()).openapi({ description: "The agents that think with a plan once signed in, by name." }),
    ...BackFields,
  })
  .openapi("SurfaceViewConnectAi");

const ConnectPage = z
  .object({
    connector: z.string(),
    label: z.string(),
    personal: z.boolean().openapi({ description: "The person's own connection, not the team's." }),
    way: z.enum(["oauth", "database"]).openapi({
      description: "`oauth`: the app's own sign-in. `database`: a connection string typed on the page.",
    }),
    ...BackFields,
  })
  .openapi("SurfaceViewConnect");

const ApprovalPage = z
  .object({
    approval: Approval,
    agent: z.string().nullable().openapi({ description: "The agent that asked, by name." }),
    ...BackFields,
  })
  .openapi("SurfaceViewApproval");

const SecretInput = SecretToVaultInput.pick({ value: true, username: true, scope: true }).partial({ scope: true });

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

  // A secret view's page (ADR 0187 §12): the value is in the request's body alone, never in an answer or an error.
  const secretSends = async (c: Context) => limited(c, "view-secret", SECRETS_PER_IP);
  const notASecret = (c: Context) => apiError(c, 403, "view.not_allowed", "This page takes no secret");
  const secretPageOf = async (c: Context) => {
    const view = await surfaceViewSession(db, secretOf(c));
    return view.kind === "secret" ? view : null;
  };

  app.openapi(
    createRoute({
      method: "get",
      path: "/view/secret",
      tags,
      ...session,
      summary: "A secret view's page: what it saves in the Vault, or the agent's request it answers",
      responses: { ...errors, 200: json(SecretPage), 404: gone },
    }),
    async (c) => {
      const view = await secretPageOf(c);
      if (!view) return notASecret(c);
      return c.json(await viewSecretPage(db, view), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/view/secret/vault",
      tags,
      ...session,
      summary: "From a page for the Vault: save the value typed there, then the page closes",
      description:
        "As the linked person, by the Vault's own rules: the login or key the page names, theirs or (with `manage_credentials`) the team's. The same key name or login saved again gets the new value. The page's session ends with it, and the right hand says in the outside chat that it is saved, by name. The value is in this body alone: no answer, error, message, job or audit line carries it. 30 sends per 10 minutes per IP address.",
      request: { body: body(SecretInput) },
      responses: {
        ...errors,
        200: json(z.object({ title: z.string(), keyHint: z.string().nullable() })),
        404: gone,
        429: errorResponse("Too many tries (`rate_limited`)"),
      },
    }),
    async (c) => {
      if (await secretSends(c)) return slowDown(c);
      const secret = secretOf(c);
      const view = await secretPageOf(c);
      if (!view?.draft) return notASecret(c);
      return c.json(await vaultCall(saveViewSecret(vaultDepsOf(deps), secret, view, c.req.valid("json"))), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/view/secret/answer",
      tags,
      ...session,
      summary: "From an agent's request's page: send the sealed value to its computer, and keep it in the Vault",
      description:
        "`box` is sealed in the browser to the request's key, as from the app's card (ADR 0027): the agent's run goes on. With `keep`, the value is also kept in the Vault for that agent (ADR 0144); `saved` says whether it was. The page's session ends with it. 30 sends per 10 minutes per IP address.",
      request: { body: body(z.object({ box: SecretBox, keep: SecretInput.optional() })) },
      responses: {
        ...errors,
        200: json(z.object({ saved: z.boolean() })),
        404: gone,
        429: errorResponse("Too many tries (`rate_limited`)"),
      },
    }),
    async (c) => {
      if (await secretSends(c)) return slowDown(c);
      const secret = secretOf(c);
      const view = await secretPageOf(c);
      if (!view || view.draft) return notASecret(c);
      const sandbox = deps.extras?.sandbox;
      if (!sandbox) throw new NotFoundError("Agent computers are not available on this server");
      const answered = await answerViewSecret(
        { vault: vaultDepsOf(deps), sandbox: { ...sandbox, pubsub: adapters.pubsub } },
        secret,
        view,
        c.req.valid("json"),
      );
      deps.wakeWorkers?.();
      return c.json(answered, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/view/secret/decline",
      tags,
      ...session,
      summary: "Not now: an agent's request goes on without it, and the page closes",
      request: { body: body(z.object({})) },
      responses: { ...errors, 204: noContent[204], 404: gone },
    }),
    async (c) => {
      const secret = secretOf(c);
      const view = await secretPageOf(c);
      if (!view) return notASecret(c);
      await declineViewSecret({ db, pubsub: adapters.pubsub, sandbox: deps.extras?.sandbox ?? null }, secret, view);
      deps.wakeWorkers?.();
      return c.body(null, 204);
    },
  );

  // The connect and approval pages (ADR 0187 §12): what the app's card would open, as the linked person, by the app's
  // own rules. A key, a sign-in's code or a connection string is in the request's body alone.
  const sends = async (c: Context) => limited(c, "view-send", SECRETS_PER_IP);
  const notThis = (c: Context) => apiError(c, 403, "view.not_allowed", "This page takes no such answer");
  /** The page's session when it is one of `kind`, with its secret. */
  const pageOf = async (c: Context, kind: SurfaceViewSession["kind"]) => {
    const secret = secretOf(c);
    const view = await surfaceViewSession(db, secret);
    return view.kind === kind ? { secret, view } : null;
  };
  const hubDeps = () => {
    const hub = deps.extras?.sandbox?.machines?.hub;
    if (!hub) throw new NotFoundError("Agent computers are not available on this server");
    return { db, pubsub: adapters.pubsub, hub, ...(deps.log ? { log: deps.log } : {}) };
  };

  app.openapi(
    createRoute({
      method: "get",
      path: "/view/connect-ai",
      tags,
      ...session,
      summary: "A connect_ai page: the way it leads with, and whether the person may add the workspace's key",
      responses: { ...errors, 200: json(ConnectAiPage), 404: gone },
    }),
    async (c) => {
      const page = await pageOf(c, "connect_ai");
      if (!page) return notThis(c);
      return c.json(await viewConnectAiPage(db, page.view), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/view/connect-ai/key",
      tags,
      ...session,
      summary: "From a connect_ai page: add the workspace's API key, then the page closes",
      description:
        "As `POST /organizations/{orgId}/credentials`, as the linked person (`manage_credentials`): checked with the provider first, refused there with its code, never stored then. The workspace's first key becomes its default. The right hand says in the outside chat that it is connected. The key is in this body alone. 30 sends per 10 minutes per IP address.",
      request: { body: body(z.object({ provider: ProviderId, apiKey: z.string().min(1).max(500) })) },
      responses: {
        ...errors,
        200: json(z.object({ provider: ProviderId, keyHint: z.string() })),
        404: gone,
        429: errorResponse("Too many tries (`rate_limited`)"),
      },
    }),
    async (c) => {
      if (await sends(c)) return slowDown(c);
      const page = await pageOf(c, "connect_ai");
      if (!page) return notThis(c);
      const { provider, apiKey } = c.req.valid("json");
      if (provider === "custom") return notThis(c);
      const { userId, orgId } = page.view;
      const label = PROVIDERS[provider].label;
      const [any] = await db
        .select({ id: schema.providerCredentials.id })
        .from(schema.providerCredentials)
        .where(and(eq(schema.providerCredentials.orgId, orgId), isNull(schema.providerCredentials.revokedAt)))
        .limit(1);
      const row = await createCredential(
        db,
        adapters.keyWrapper,
        userId,
        orgId,
        { provider, label, apiKey, makeDefault: !any },
        {
          fetch: deps.extras?.http,
          verify: (await keyTester(deps, userId))?.verifyKey,
          keyWrappers: [adapters.keyWrapper, ...adapters.legacyKeyWrappers],
        },
      );
      await finishConnectView({ db, pubsub: adapters.pubsub }, page.secret, page.view, label);
      return c.json({ provider, keyHint: row.keyHint }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/view/connect-ai/sign-in",
      tags,
      ...session,
      summary: "From a connect_ai page: begin a Claude or ChatGPT plan's sign-in on the workspace's computer",
      description:
        "As `POST …/machines/{machineId}/account-logins`, as the linked person, on the computer of the first agent offered, else the first of the workspace's they may use: the account is theirs. The page then reads and answers that sign-in alone; beginning another replaces it. 409 `view.no_computer` where there is none. 30 sends per 10 minutes per IP address, and as the app, 10 sign-ins per 15 minutes per person.",
      request: { body: body(z.object({ kind: z.enum(VIEW_SIGN_IN_KINDS) })) },
      responses: {
        ...errors,
        201: json(AccountLogin, "Started"),
        404: gone,
        409: errorResponse("No computer to sign in on (`view.no_computer`), or it is offline (`machine.offline`)"),
        429: errorResponse("Too many tries (`rate_limited`)"),
      },
    }),
    async (c) => {
      if (await sends(c)) return slowDown(c);
      const page = await pageOf(c, "connect_ai");
      if (!page) return notThis(c);
      // Each one starts the provider's CLI on the computer: the app's own limit per person (`machine-accounts.ts`).
      const limit = await adapters.rateLimiter.consume(`account-login:${page.view.userId}`, {
        limit: 10,
        windowMs: 15 * 60_000,
      });
      if (!limit.allowed) return apiError(c, 429, "rate_limited", "Too many sign-ins started. Try again later.");
      return c.json(await beginViewSignIn(hubDeps(), page.secret, page.view, c.req.valid("json").kind), 201);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/view/connect-ai/sign-in/code",
      tags,
      ...session,
      summary: "From a connect_ai page: Claude's code, sealed in the browser to the computer's key, for its sign-in",
      request: { body: body(z.object({ box: SecretBox })) },
      responses: { ...errors, 204: noContent[204], 404: gone },
    }),
    async (c) => {
      const page = await pageOf(c, "connect_ai");
      if (!page) return notThis(c);
      await viewSignInCode(hubDeps(), page.view, c.req.valid("json").box);
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/view/connect-ai/sign-in",
      tags,
      ...session,
      summary: "Where the page's sign-in is; once done, the agents offered think with it and the page closes",
      description:
        "Once `done`: each agent offered is moved onto the new account as `PUT …/agents/{agentId}/brain` would, with the person's own rights (`moved`, `notMoved`: their ids), and the right hand says in the outside chat that it is connected.",
      responses: {
        ...errors,
        200: json(
          AccountLoginStatus.extend({ moved: z.array(z.uuid()).optional(), notMoved: z.array(z.uuid()).optional() }),
        ),
        404: gone,
      },
    }),
    async (c) => {
      const page = await pageOf(c, "connect_ai");
      if (!page) return notThis(c);
      return c.json(await viewSignInStatus(hubDeps(), page.secret, page.view), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/view/connect",
      tags,
      ...session,
      summary: "A connect page: the app it connects, and whose connection it makes",
      responses: { ...errors, 200: json(ConnectPage), 404: gone },
    }),
    async (c) => {
      const page = await pageOf(c, "connect");
      if (!page) return notThis(c);
      return c.json(viewConnectPage(page.view), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/view/connect/start",
      tags,
      ...session,
      summary: "From a connect page: start the app's own sign-in; open the returned URL in this tab",
      description:
        "As the app's connect routes, as the linked person: a catalog connector's OAuth, a one-click server's (its tools then take our suggested classification), or a mailbox's through Composio. The provider sends the person back to `/v`, with what it returned in the fragment, and this tab finishes with `POST /view/connect/complete`. A server connected with no sign-in answers `connected` and the page closes. 422 `view.needs_key`: it connects with a key, in the app.",
      request: { body: body(z.object({})) },
      responses: {
        ...errors,
        200: json(z.object({ url: z.string().nullable(), connected: z.boolean() })),
        404: gone,
        422: errorResponse("It connects with a key, typed in the app (`view.needs_key`)"),
      },
    }),
    async (c) => {
      const page = await pageOf(c, "connect");
      const app_ = page?.view.app;
      if (!page || !app_ || app_.connector === "database") return notThis(c);
      const { userId, orgId } = page.view;
      const custom = customDepsOf(deps);
      if (app_.connector === "gmail" || app_.connector === "outlook") {
        const started = await startComposioConnect(mailDepsOf(deps), userId, orgId, {
          provider: app_.connector,
          back: "view",
        });
        await updateViewSession(db, page.secret, { ...page.view, mailAccountId: started.accountId });
        return c.json({ url: started.redirectUrl, connected: false }, 200);
      }
      // A service in both lists connects as the app's store lists it: our connector once this server has its OAuth app.
      const preset = offersCatalog(app_.connector, custom.oauthApps) ? null : mcpPreset(app_.connector);
      if (!preset) {
        if (!(app_.connector in CONNECTOR_CATALOG)) return notThis(c);
        if (!signsInByOAuth(app_.connector, custom.oauthApps)) {
          return apiError(c, 422, "view.needs_key", "It connects with a key, in the app");
        }
        const { authorizeUrl } = await startOAuth(custom, userId, orgId, app_.connector, {
          personal: app_.personal,
          returnTo: VIEW_OAUTH_RETURN,
        });
        return c.json({ url: authorizeUrl, connected: false }, 200);
      }
      const way = connectorListing({ oauthApps: custom.oauthApps ?? {}, composio: custom.composio }).find(
        (e) => e.id === preset.id,
      );
      if (way?.soon)
        throw new ValidationError(`${preset.label} hasn't approved agentes.chat yet`, "connector.not_approved");
      const started = await connectCustomServer(custom, userId, orgId, {
        serverUrl: way?.serverUrl ?? preset.serverUrl,
        label: preset.label,
        returnTo: VIEW_OAUTH_RETURN,
        personal: app_.personal,
      });
      if (started.status === "oauth") return c.json({ url: started.authorizeUrl, connected: false }, 200);
      if (started.status === "needs_key")
        return apiError(c, 422, "view.needs_key", "It connects with a key, in the app");
      await finishConnectView({ db, pubsub: adapters.pubsub }, page.secret, page.view, app_.label);
      return c.json({ url: null, connected: true }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/view/connect/complete",
      tags,
      ...session,
      summary: "From a connect page back from the provider: finish connecting, then the page closes",
      description:
        "`state` and `code` as the provider returned them to `/v`: the state must be one this page started, for this person and workspace, unused and not expired. Or `mail: connected`, back from a mailbox's sign-in: its mailbox must be connected now. The right hand says in the outside chat that it is connected.",
      request: {
        body: body(
          z.union([
            z.object({ state: z.string().min(1).max(200), code: z.string().min(1).max(2000) }),
            z.object({ mail: z.literal("connected") }),
          ]),
        ),
      },
      responses: { ...errors, 200: json(z.object({ connected: z.boolean() })), 404: gone },
    }),
    async (c) => {
      const page = await pageOf(c, "connect");
      const app_ = page?.view.app;
      if (!page || !app_) return notThis(c);
      const { userId, orgId } = page.view;
      const input = c.req.valid("json");
      const done = () => finishConnectView({ db, pubsub: adapters.pubsub }, page.secret, page.view, app_.label);
      if ("mail" in input) {
        const accountId = page.view.mailAccountId;
        const [mailbox] = accountId
          ? await db
              .select({ status: schema.mailAccounts.status })
              .from(schema.mailAccounts)
              .where(and(eq(schema.mailAccounts.orgId, orgId), eq(schema.mailAccounts.id, accountId)))
          : [];
        if (mailbox?.status !== "active") return c.json({ connected: false }, 200);
        await done();
        return c.json({ connected: true }, 200);
      }
      const started = await peekOAuthState({ db }, input.state);
      if (!started || started.orgId !== orgId || started.userId !== userId || !isViewReturn(started.returnTo)) {
        throw new NotFoundError("This authorization link is invalid or expired");
      }
      const custom = customDepsOf(deps);
      const { connection } = await completeOAuth(custom, { id: userId }, input);
      await afterOAuthConnected(custom, connection, userId);
      await done();
      return c.json({ connected: true }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/view/connect/database",
      tags,
      ...session,
      summary: "From a connect page for a database: connect it with its connection string, then the page closes",
      description:
        "As `POST /organizations/{orgId}/databases`, as the linked person (`manage_connectors`): tested first, its password sealed. A test that fails answers 422 with why, and the page stays open. The string is in this body alone. 30 sends per 10 minutes per IP address.",
      request: { body: body(z.object({ url: z.string().min(1).max(2000) })) },
      responses: {
        ...errors,
        200: json(z.object({ label: z.string() })),
        404: gone,
        422: json(z.object({ error: DbTestError }), "The connection test failed"),
        429: errorResponse("Too many tries (`rate_limited`)"),
      },
    }),
    async (c) => {
      if (await sends(c)) return slowDown(c);
      const page = await pageOf(c, "connect");
      if (!page) return notThis(c);
      if (page.view.app?.connector !== "database") return notThis(c);
      const { userId, orgId } = page.view;
      const r = await createDatabaseConnection(databaseDepsOf(deps), userId, orgId, { url: c.req.valid("json").url });
      if (!r.ok) return c.json({ error: r.error }, 422);
      await finishConnectView({ db, pubsub: adapters.pubsub }, page.secret, page.view, r.connection.label);
      return c.json({ label: r.connection.label }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/view/approval",
      tags,
      ...session,
      summary: "An approval page: the request as the app's card shows it",
      responses: { ...errors, 200: json(ApprovalPage), 404: gone },
    }),
    async (c) => {
      const page = await pageOf(c, "approval");
      if (!page) return notThis(c);
      return c.json(await viewApprovalPage(db, page.view), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/view/approval/decide",
      tags,
      ...session,
      summary: "From an approval page: approve or refuse the request, then the page closes",
      description:
        "As `POST /organizations/{orgId}/approvals/{approvalId}/approve|refuse`, as the linked person: who may decide is the app's rule, and the decision is kept as made on the outside chat. 409 once it was decided or ran out. 30 sends per 10 minutes per IP address.",
      request: {
        body: body(z.object({ decision: z.enum(["approve", "refuse"]), reason: z.string().max(500).optional() })),
      },
      responses: {
        ...errors,
        200: json(z.object({ status: z.string() })),
        404: gone,
        429: errorResponse("Too many tries (`rate_limited`)"),
      },
    }),
    async (c) => {
      if (await sends(c)) return slowDown(c);
      const page = await pageOf(c, "approval");
      if (!page) return notThis(c);
      const memory = deps.extras?.context ? memoryJudging(deps.extras.context) : undefined;
      const decided = await decideViewApproval(
        { db, pubsub: adapters.pubsub, ...(memory ? { memory } : {}) },
        page.secret,
        page.view,
        c.req.valid("json"),
      );
      deps.wakeWorkers?.();
      return c.json(decided, 200);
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
