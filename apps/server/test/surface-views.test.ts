import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, eq, schema } from "@agenteschat/db";
import {
  DESKTOP_SCOPE,
  grantScopes,
  openLinkToken,
  SEND_VIEW_LINK_TOOL,
  SURFACE_PREFIX,
  setBillingHold,
  setSurface,
  sha256,
  surfaceFromConfig,
} from "@agenteschat/engine";
import type { ModelRequest } from "@agenteschat/providers";
import { createLogger } from "../src/logger";
import { type OperatorDeps, operatorFetch } from "../src/operator/app";
import { VIEW_PROTOCOL, viewSocketSecret } from "../src/realtime/streams";
import {
  type Browser,
  browser,
  createTestServer,
  joinByInvitation,
  listen,
  ORIGIN,
  pairComputer,
  seedOrg,
  signUp,
  type TestServer,
  upgradeStatus,
} from "./harness";

const BRIDGE = "bridge-test-token-".padEnd(48, "y");
const SENDER = "sender-6006";

/** The right hand asks for the view the person's words name. */
const reply = (req: ModelRequest) => {
  const last = JSON.stringify(req.messages.at(-1)?.content);
  if (last.includes("tool_result")) return { chunks: ["Aqui está."] };
  const view = last.includes("mostra a tela")
    ? { view: "screen", agent: "@dev" }
    : last.includes("mostra a tarefa")
      ? { view: "task", task: 1 }
      : last.includes("mostra o quadro")
        ? { view: "board" }
        : last.includes("mostra o plano")
          ? { view: "plan" }
          : null;
  return view ? { chunks: [], toolUses: [{ name: SEND_VIEW_LINK_TOOL, input: view }] } : { chunks: ["ok"] };
};

let t: TestServer;
let server: ReturnType<typeof listen>;
let owner: Browser;
let org: Awaited<ReturnType<typeof seedOrg>>;
let inbound = 0;

beforeAll(async () => {
  t = await createTestServer({
    env: {
      SURFACE_BRIDGE_TOKEN: BRIDGE,
      SURFACE_NAME: "Example Chat",
      SURFACE_OPEN_URL: "https://chat.example.com/open?text={text}",
      ALLOW_SIGNUP: "true",
    },
    reply,
  });
  server = listen(t);
  setSurface(surfaceFromConfig(t.config));
  owner = browser(t);
  await signUp(owner, "ana@example.com");
  org = await seedOrg(owner);
  await linkSender(owner, SENDER);
});
afterAll(async () => {
  await Promise.race([server.stop(true), Bun.sleep(500)]);
  await t.close();
});
beforeEach(() => setSurface(surfaceFromConfig(t.config)));
afterEach(() => setSurface(null));

async function bridge(path: string, init: { json?: unknown; form?: Record<string, string> } = {}) {
  const deps: OperatorDeps = {
    db: t.db,
    config: t.config,
    version: "test",
    log: createLogger("error"),
    surface: t.services,
  };
  const fetch = operatorFetch(deps);
  if (!fetch) throw new Error("no listener");
  const form = new FormData();
  for (const [key, value] of Object.entries(init.form ?? {})) form.append(key, value);
  return fetch(
    new Request(`http://127.0.0.1${SURFACE_PREFIX}${path}`, {
      method: init.json !== undefined || init.form ? "POST" : "GET",
      headers: {
        authorization: `Bearer ${BRIDGE}`,
        ...(init.json !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: init.json !== undefined ? JSON.stringify(init.json) : init.form ? form : undefined,
    }),
  );
}

async function linkSender(b: Browser, externalId: string) {
  const minted = await b(`/api/app/organizations/${org.orgId}/surface-link/code`, { json: {} });
  const { code } = (await minted.json()) as { code: string };
  const claimed = await bridge("/links/claim", {
    json: { externalId, display: "+1 555 0100", profileName: null, code },
  });
  const { linkId } = (await claimed.json()) as { linkId: string };
  const confirmed = await b(`/api/app/me/surface-links/${linkId}/confirm`, { json: {} });
  if (confirmed.status !== 200) throw new Error(`confirm failed: ${confirmed.status}`);
  // The "linked" notice is not under test here.
  await t.db.delete(schema.surfaceDeliveries);
  return linkId;
}

type Listed = { id: string; text: string; views?: { kind: string; title: string; url: string }[] };

/** What a message from the surface brings back: the deliveries of its turn, each closed as sent. */
async function ask(text: string, externalId = SENDER): Promise<Listed[]> {
  const posted = await bridge("/messages", { form: { externalId, inboundId: `in-${++inbound}`, text } });
  if (posted.status !== 201) throw new Error(`post failed: ${posted.status} ${await posted.text()}`);
  await t.drain();
  const { deliveries } = (await (await bridge("/deliveries")).json()) as { deliveries: Listed[] };
  await bridge("/deliveries/taken", { json: { sent: deliveries.map((d) => d.id), unsent: [] } });
  return deliveries;
}

const tokenOf = (url: string | undefined) => url?.split("#t=")[1] ?? "";
/** A page with no session of its own: our Origin, and its secret once it has one. */
const page = (path: string, init: { json?: unknown; session?: string; origin?: string | null } = {}) =>
  t.app.request(`/api/app/view${path}`, {
    method: init.json !== undefined ? "POST" : "GET",
    headers: {
      ...(init.origin === null ? {} : { origin: init.origin ?? ORIGIN }),
      ...(init.json !== undefined ? { "content-type": "application/json" } : {}),
      ...(init.session ? { authorization: `Bearer ${init.session}` } : {}),
    },
    body: init.json !== undefined ? JSON.stringify(init.json) : undefined,
  });
const codeOf = async (res: Response) => [res.status, ((await res.json()) as { error?: { code?: string } }).error?.code];

/** A link for `text`, opened: the page's session, and the link's token. */
async function opened(text: string, externalId = SENDER) {
  const [delivery] = await ask(text, externalId);
  const token = tokenOf(delivery?.views?.[0]?.url);
  const res = await page("/open", { json: { token } });
  if (res.status !== 200) throw new Error(`open failed: ${res.status} ${await res.text()}`);
  return { ...((await res.json()) as { session: string; view: Record<string, unknown> }), token };
}

test("a reply the right hand sent a page with carries `views`; any other has no such field", async () => {
  const [plain] = await ask("oi");
  expect(plain?.text).toBe("ok");
  expect(plain && "views" in plain).toBe(false);
  const [delivery] = await ask("mostra o quadro");
  expect(delivery?.text).toBe("Aqui está.");
  expect(delivery?.views?.map((v) => [v.kind, v.title])).toEqual([["board", "Tarefas"]]);
  expect(delivery?.views?.[0]?.url).toMatch(/^http:\/\/localhost:3000\/v#t=[A-Za-z0-9_-]{40,}$/);
});

test("the token is traded by a post from our own page, again while it lasts: no cookie, nothing kept, and a plain fetch opens nothing", async () => {
  const [delivery] = await ask("mostra o quadro");
  const token = tokenOf(delivery?.views?.[0]?.url);
  // What a preview robot does: it fetches the address, which never holds what follows the `#`.
  await t.app.request("/v");
  expect((await page("/open")).status).toBe(404);
  expect(await codeOf(await page("/open", { json: { token }, origin: "https://elsewhere.example.com" }))).toEqual([
    403,
    "bad_origin",
  ]);
  // The link is still there to open, kept by its hash alone.
  expect(
    await t.db
      .select()
      .from(schema.verifications)
      .where(eq(schema.verifications.identifier, `surface-view:${sha256(token)}`)),
  ).toHaveLength(1);

  const res = await page("/open", { json: { token } });
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(res.headers.getSetCookie()).toEqual([]);
  const { session, view } = (await res.json()) as { session: string; view: Record<string, unknown> };
  expect(view).toMatchObject({
    kind: "board",
    orgName: "Acme",
    title: "Tarefas",
    locale: "pt-BR",
    surface: "Example Chat",
  });
  expect(session).not.toBe(token);

  // A board's link opens again, with no sign-in and no cookie, each time a page of its own.
  const again = await page("/open", { json: { token } });
  expect(again.status).toBe(200);
  expect(again.headers.getSetCookie()).toEqual([]);
  expect(((await again.json()) as { session: string }).session).not.toBe(session);
  expect((await page("/me", { session })).status).toBe(200);
  expect(await codeOf(await page("/open", { json: { token: "x".repeat(43) } }))).toEqual([404, "view.gone"]);
});

test("every read is the page's secret's: none without it, none with a session cookie, none with the link's token", async () => {
  const [delivery] = await ask("mostra o quadro");
  const token = tokenOf(delivery?.views?.[0]?.url);
  const { session } = (await (await page("/open", { json: { token } })).json()) as { session: string };
  expect((await page("/me", { session })).status).toBe(200);
  expect(await codeOf(await page("/me"))).toEqual([404, "view.gone"]);
  expect(await codeOf(await page("/me", { session: token }))).toEqual([404, "view.gone"]);
  // Signed in to the app in the same browser: the cookie opens no page.
  expect(await codeOf(await owner("/api/app/view/board"))).toEqual([404, "view.gone"]);
});

test("the board and its tasks read as the person; a board's page shows no screen", async () => {
  const made = await owner(`/api/app/organizations/${org.orgId}/issues`, { json: { title: "Relatório de vendas" } });
  const task = (await made.json()) as { id: string; number: number };
  const { session } = await opened("mostra o quadro");
  const board = (await (await page("/board", { session })).json()) as { tasks: { id: string; title: string }[] };
  expect(board.tasks.map((x) => x.title)).toContain("Relatório de vendas");
  const one = (await (await page(`/tasks/${task.id}`, { session })).json()) as Record<string, unknown>;
  expect(one).toMatchObject({ id: task.id, title: "Relatório de vendas", status: "todo", files: [], messages: [] });
  // Nothing of the app's own task leaves that the page doesn't draw.
  expect(Object.keys(one)).not.toContain("audience");
  expect(await codeOf(await page(`/tasks/${crypto.randomUUID()}`, { session }))).toEqual([404, "not_found"]);
  expect(await codeOf(await page("/screen", { session }))).toEqual([403, "view.not_allowed"]);
  expect(await codeOf(await page("/screen/takeover", { session, json: {} }))).toEqual([403, "view.not_allowed"]);
});

test("a person who left the workspace gets the expired answer on the page's next read, and from the link again", async () => {
  const bea = await joinByInvitation(t, owner, org.orgId, "bea@example.com", { role: "member" });
  await linkSender(bea, "sender-bea");
  const { session, token } = await opened("mostra o quadro", "sender-bea");
  expect((await page("/board", { session })).status).toBe(200);
  const [member] = await t.db.select().from(schema.users).where(eq(schema.users.email, "bea@example.com"));
  await t.db
    .delete(schema.organizationMembers)
    .where(
      and(eq(schema.organizationMembers.orgId, org.orgId), eq(schema.organizationMembers.userId, member?.id ?? "")),
    );
  expect(await codeOf(await page("/board", { session }))).toEqual([404, "view.gone"]);
  expect(await codeOf(await page("/me", { session }))).toEqual([404, "view.gone"]);
  expect(await codeOf(await page("/open", { json: { token } }))).toEqual([404, "view.gone"]);
});

test("taking control from the page is the app's own take over, with its checks, and the page then closes sooner", async () => {
  const api = (path: string, init?: Parameters<Browser>[1]) =>
    owner(`/api/app/organizations/${org.orgId}${path}`, init);
  const machine = await pairComputer(t, api, { os: "linux", arch: "x64", hostname: "box", version: "0.1.0" });
  await t.db.update(schema.agents).set({ machineId: machine.machineId }).where(eq(schema.agents.id, org.agentId));
  await grantScopes(t.db, org.orgId, org.agentId, [{ connectionId: null, scope: DESKTOP_SCOPE }]);
  const { session, view } = await opened("mostra a tela");
  expect(view).toMatchObject({ kind: "screen", agentId: org.agentId, agentName: "Dev", control: false });

  // What the page reads of the screen is what the app's own route answers the same person.
  const mine = (await (await api(`/agents/${org.agentId}/desktop`)).json()) as Record<string, unknown>;
  const seen = (await (await page("/screen", { session })).json()) as { me: string; status: Record<string, unknown> };
  expect(seen.status).toEqual(mine);

  // While the agent may not use its screen, the app refuses the take over, and so does the page, with the same answer.
  const scope = and(eq(schema.agentScopes.agentId, org.agentId), eq(schema.agentScopes.scope, DESKTOP_SCOPE));
  await t.db.delete(schema.agentScopes).where(scope);
  const refusedInApp = await codeOf(await api(`/agents/${org.agentId}/desktop/takeover`, { json: {} }));
  expect(refusedInApp[0]).toBe(403);
  expect(await codeOf(await page("/screen/takeover", { session, json: {} }))).toEqual(refusedInApp);
  expect((await (await page("/me", { session })).json()) as { control: boolean }).toMatchObject({ control: false });
  await grantScopes(t.db, org.orgId, org.agentId, [{ connectionId: null, scope: DESKTOP_SCOPE }]);

  const taken = (await (await page("/screen/takeover", { session, json: {} })).json()) as {
    handoff: { id: string; screen: string; kind: string; status: string; controllerUserId: string };
    view: { control: boolean; expiresAt: string };
  };
  expect(taken.handoff).toMatchObject({
    screen: "desktop",
    kind: "takeover",
    status: "active",
    controllerUserId: seen.me,
  });
  expect(taken.view.control).toBe(true);
  expect(Date.parse(taken.view.expiresAt) - Date.now()).toBeLessThanOrEqual(15 * 60_000);
  // The app sees the same handoff: one row, made by the same code.
  const inApp = (await (await api(`/agents/${org.agentId}/desktop/handoff`)).json()) as { handoff: { id: string } };
  expect(inApp.handoff.id).toBe(taken.handoff.id);

  const back = (await (await page("/screen/done", { session, json: {} })).json()) as { handoff: { status: string } };
  expect(back.handoff.status).toBe("done");
  expect(await (await api(`/agents/${org.agentId}/desktop/handoff`)).json()).toEqual({ handoff: null });
  expect(await (await page("/screen/done", { session, json: {} })).json()).toEqual({ handoff: null });
});

test("the screen's socket opens with the page's secret for its own agent alone, and control only once taken", async () => {
  const { session } = await opened("mostra a tela");
  const board = await opened("mostra o quadro");
  const url = (agentId: string, mode: string, path = "desktop") =>
    `ws://127.0.0.1:${server.port}/api/${path}?orgId=${org.orgId}&agentId=${agentId}&mode=${mode}&cols=80&rows=24`;
  const as = (secret: string, origin = ORIGIN) => ({ origin, "sec-websocket-protocol": `${VIEW_PROTOCOL}, ${secret}` });

  expect(viewSocketSecret(new Headers(as(session)))).toBe(session);
  expect(viewSocketSecret(new Headers({ "sec-websocket-protocol": session }))).toBeNull();
  // No session and no secret: the app's own answer.
  expect(await upgradeStatus(url(org.agentId, "watch"), { origin: ORIGIN })).toBe(401);
  expect(await upgradeStatus(url(org.agentId, "watch"), as("x".repeat(43)))).toBe(403);
  expect(await upgradeStatus(url(org.agentId, "watch"), as(board.session))).toBe(403);
  expect(await upgradeStatus(url(org.agentId, "watch"), as(session, "https://elsewhere.example.com"))).toBe(403);
  expect(await upgradeStatus(url(crypto.randomUUID(), "watch"), as(session))).toBe(403);
  // Never a shell, and no control before the person took it on the page.
  expect(await upgradeStatus(url(org.agentId, "watch", "terminal"), as(session))).toBe(403);
  expect(await upgradeStatus(url(org.agentId, "control"), as(session))).toBe(403);

  const socket = new WebSocket(url(org.agentId, "watch"), {
    headers: { origin: ORIGIN },
    protocols: [VIEW_PROTOCOL, session],
  } as unknown as string[]);
  const openedAs = await new Promise<string>((resolve, reject) => {
    socket.onopen = () => resolve(socket.protocol);
    socket.onerror = () => reject(new Error("the socket didn't open"));
  });
  expect(openedAs).toBe(VIEW_PROTOCOL);
  socket.close();

  await page("/screen/takeover", { session, json: {} });
  expect(await upgradeStatus(url(org.agentId, "control"), as(session))).not.toBe(403);
  await page("/screen/done", { session, json: {} });
});

test("the right hand never sends a plan view: only a billing hold makes one", async () => {
  const [delivery] = await ask("mostra o plano");
  expect(delivery?.text).toBe("Aqui está.");
  expect(delivery && "views" in delivery).toBe(false);
});

test("on a billing hold the chat's card carries the plan view with plans=true, and its page opens the billing service back to /v", async () => {
  const SECRET = "b".repeat(32);
  const config = t.config as { BILLING_URL?: string; BILLING_LINK_SECRET?: string };
  Object.assign(config, { BILLING_URL: "https://billing.example.com", BILLING_LINK_SECRET: SECRET });
  const standing = { db: t.db, pubsub: t.adapters.pubsub };
  const board = await opened("mostra o quadro");
  try {
    await setBillingHold(standing, org.orgId, "payment");
    const posted = await bridge("/messages", {
      form: { externalId: SENDER, inboundId: `in-${++inbound}`, text: "oi" },
    });
    expect(posted.status).toBe(201);
    await t.drain();
    type Card = Listed & { planHold: boolean };
    // A service that doesn't ask for plans gets the card with no view of a kind it can't read.
    const old = (await (await bridge("/deliveries")).json()) as { deliveries: Card[] };
    expect(old.deliveries.map((d) => [d.planHold, d.text, d.views])).toEqual([
      [true, "Guardei sua mensagem. Escolha um plano para Acme e eu respondo aqui mesmo.", undefined],
    ]);
    const { deliveries } = (await (await bridge("/deliveries?plans=true")).json()) as { deliveries: Card[] };
    const [card] = deliveries;
    expect(card?.views?.map((v) => [v.kind, v.title])).toEqual([["plan", "Plano de Acme"]]);
    await bridge("/deliveries/taken", { json: { sent: deliveries.map((d) => d.id), unsent: [] } });

    const res = await page("/open", { json: { token: tokenOf(card?.views?.[0]?.url) } });
    const { session, view } = (await res.json()) as { session: string; view: Record<string, unknown> };
    expect(view).toMatchObject({ kind: "plan", title: "Plano de Acme", orgName: "Acme", agentId: null, taskId: null });
    expect(Date.parse(String(view.expiresAt)) - Date.now()).toBeLessThanOrEqual(30 * 60_000);
    expect(await (await page("/plan", { session })).json()).toEqual({
      orgName: "Acme",
      held: true,
      surface: "Example Chat",
      backUrl: "https://chat.example.com/open?text=",
    });
    expect(await codeOf(await page("/screen", { session }))).toEqual([403, "view.not_allowed"]);

    const link = (await (await page("/billing-link", { session, json: {} })).json()) as { url: string };
    expect(link.url).toMatch(/^https:\/\/billing\.example\.com\/link\?t=v2\./);
    expect(openLinkToken(SECRET, new URL(link.url).searchParams.get("t") ?? "")).toMatchObject({
      orgId: org.orgId,
      from: "surface",
      return: "/v",
    });
    // A board's page gets no billing link, and a server with no billing service none at all.
    expect(await codeOf(await page("/billing-link", { session: board.session, json: {} }))).toEqual([
      403,
      "view.not_allowed",
    ]);
    config.BILLING_URL = undefined;
    expect(await codeOf(await page("/billing-link", { session, json: {} }))).toEqual([404, "billing.off"]);
    config.BILLING_URL = "https://billing.example.com";

    // Paid: the page sees it, and mints no other link.
    await setBillingHold(standing, org.orgId, null);
    expect(await (await page("/plan", { session })).json()).toMatchObject({ held: false });
    expect(await codeOf(await page("/billing-link", { session, json: {} }))).toEqual([409, "billing.not_held"]);
  } finally {
    Object.assign(config, { BILLING_URL: undefined, BILLING_LINK_SECRET: undefined });
    await setBillingHold(standing, org.orgId, null);
    await t.drain();
    await t.db.delete(schema.surfaceDeliveries);
  }
});

test("the app's OpenAPI document names the page's routes, each behind the page's secret but the trade", async () => {
  const doc = (await (await t.app.request("/api/openapi.json")).json()) as {
    paths: Record<string, Record<string, { security?: unknown[] }>>;
    components: { securitySchemes: Record<string, unknown> };
  };
  const paths = Object.keys(doc.paths).filter((p) => p.startsWith("/app/view/"));
  expect(paths.sort()).toEqual([
    "/app/view/billing-link",
    "/app/view/board",
    "/app/view/me",
    "/app/view/open",
    "/app/view/plan",
    "/app/view/screen",
    "/app/view/screen/done",
    "/app/view/screen/takeover",
    "/app/view/tasks/{taskId}",
  ]);
  expect(doc.components.securitySchemes.viewSession).toMatchObject({ type: "http", scheme: "bearer" });
  for (const path of paths) {
    const [operation] = Object.values(doc.paths[path] ?? {});
    expect([path, operation?.security]).toEqual([path, path.endsWith("/open") ? undefined : [{ viewSession: [] }]]);
  }
});
