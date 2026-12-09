import { afterEach, describe, expect, test } from "bun:test";
import { createMemoryRateLimiter } from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import type { ModelRequest } from "@agenteschat/providers";
import {
  addChannelMember,
  approvalViewLinks,
  claimLink,
  confirmLink,
  createSetupToolSource,
  createSurfaceViewToolSource,
  decideViewApproval,
  drainOutbox,
  finishConnectView,
  getApproval,
  insertMessage,
  listSurfaceDeliveries,
  lodiFor,
  mintLinkCode,
  notifyApproval,
  openPersonAgentDm,
  openSurfaceView,
  postFromSurface,
  queueSurfaceDelivery,
  setSurface,
  surfaceViewSession,
  viewApprovalPage,
  viewConnectAiPage,
  viewConnectPage,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

const { approvals, agentRuns, agentRunSteps, surfaceDeliveries, notifications } = schema;

const SENDER = "sender-6006";
const SURFACE = { id: "example chat", name: "Example Chat", openUrl: "https://chat.example.com/open?text={text}" };

let f: Fixture;
afterEach(async () => {
  setSurface(null);
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

/** What the model does for each thing the person writes. */
const reply = (req: ModelRequest) => {
  const last = JSON.stringify(req.messages.at(-1)?.content);
  if (last.includes("tool_result")) return { chunks: ["Toque no botão."] };
  if (last.includes("conecta uma ia")) {
    return { chunks: [], toolUses: [{ name: "offer_connect_ai", input: { what: "claude", why: "Para pensar." } }] };
  }
  if (last.includes("conecta o linear")) {
    return { chunks: [], toolUses: [{ name: "offer_connect_app", input: { app: "Linear", why: "Para as tarefas." } }] };
  }
  if (last.includes("conecta o telegram")) {
    return { chunks: [], toolUses: [{ name: "offer_connect_app", input: { app: "Telegram", why: "Para avisar." } }] };
  }
  if (last.includes("conecta o banco")) {
    return { chunks: [], toolUses: [{ name: "offer_connect_app", input: { app: "postgres", why: "Para ler." } }] };
  }
  return { chunks: ["ok"] };
};

async function start() {
  f = await setup({
    rightHand: true,
    toolSources: [createSetupToolSource({}), createSurfaceViewToolSource()],
    reply,
  });
  setSurface({ ...SURFACE, only: null });
}

async function link(userId = f.owner.id, externalId = SENDER) {
  const { code } = await mintLinkCode(f.db, userId, f.org.id);
  const claimed = await claimLink({ db: f.db }, { externalId, display: "+1 555 0100", profileName: null, code });
  await confirmLink({ db: f.db }, userId, claimed.link.id);
  await f.db.delete(surfaceDeliveries);
  return claimed.link.id;
}

const fromSurface = async (text: string, inboundId: string, externalId = SENDER) => {
  const posted = await postFromSurface(
    {
      db: f.db,
      pubsub: f.pubsub,
      judge: f.context.judge,
      artifacts: f.artifactDeps,
      voice: null,
      rateLimiter: createMemoryRateLimiter(),
    },
    { externalId, inboundId, text, files: [] },
  );
  await drainOutbox(f.db, f.handlers);
  return posted;
};

const list = (options: { pages?: boolean; nudges?: boolean } = { pages: true }) =>
  listSurfaceDeliveries({ db: f.db, pubsub: f.pubsub, artifacts: f.artifactDeps }, 10, options);
const tokenOf = (url: string) => url.split("#t=")[1] ?? "";
const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: { code?: string }) => e.code ?? "error",
  );
const results = async (name: string) =>
  (await f.db.select().from(agentRunSteps))
    .filter((s) => s.kind === "tool_result" && s.data.name === name)
    .map((s) => s.data as { content: string; isError: boolean });

/** Opens a view's link as its page would: its session's secret and the session read back. */
async function open(url: string) {
  const { session } = await openSurfaceView(f.db, tokenOf(url));
  return { secret: session, view: await surfaceViewSession(f.db, session) };
}

describe("connect pages asked on a surface turn", () => {
  test("offer_connect_ai sends a connect_ai page instead of being refused, and posts no card", async () => {
    await start();
    await link();
    await fromSurface("conecta uma ia", "in-1");
    const [result] = await results("offer_connect_ai");
    expect(result?.isError).toBe(false);
    expect(result?.content).toContain("Never ask for a key");
    expect(result?.content).not.toContain("http");
    // No card in the conversation: the page stands for it.
    const cards = (await f.db.select().from(schema.messages)).filter((m) => m.meta.actionCard);
    expect(cards).toEqual([]);

    // An older service, which asks for no pages, gets none.
    expect((await list({}))[0]?.views).toEqual([]);
    const [delivery] = await list();
    expect(delivery?.views.map((v) => [v.kind, v.title])).toEqual([["connect_ai", "Conectar uma IA"]]);
    const { view } = await open(delivery?.views[0]?.url ?? "");
    const lodi = await lodiFor(f.db, f.org.id);
    expect(view.ai).toEqual({ what: "claude", provider: null, agentIds: [lodi?.id ?? ""] });
    expect(await viewConnectAiPage(f.db, view)).toMatchObject({
      what: "claude",
      canKey: true,
      surface: "Example Chat",
      backUrl: "https://chat.example.com/open?text=",
    });
  });

  test("offer_connect_app sends a connect page: the team's for an admin, a member's own otherwise", async () => {
    await start();
    await link();
    await fromSurface("conecta o linear", "in-1");
    const [delivery] = await list();
    expect(delivery?.views.map((v) => v.kind)).toEqual(["connect"]);
    const { view } = await open(delivery?.views[0]?.url ?? "");
    expect(viewConnectPage(view)).toMatchObject({
      connector: "linear",
      label: "Linear",
      personal: false,
      way: "oauth",
    });

    const bea = await addMember(f.db, f.org.id, "member", "bea");
    await link(bea.id, "sender-bea");
    await fromSurface("conecta o linear", "in-2", "sender-bea");
    const mine = (await list()).find((d) => d.externalId === "sender-bea");
    const page = await open(mine?.views[0]?.url ?? "");
    expect(page.view.app).toMatchObject({ connector: "linear", personal: true });
  });

  test("an app that connects with a key alone gets no page it can't finish: the reply says where it is typed", async () => {
    await start();
    await link();
    await fromSurface("conecta o telegram", "in-1");
    const [result] = await results("offer_connect_app");
    expect(result?.isError).toBe(true);
    expect(result?.content).toContain("Telegram connects with a key");
    const cards = (await f.db.select().from(schema.messages)).filter((m) => m.meta.actionCard);
    expect(cards).toEqual([]);
    expect((await list()).flatMap((d) => d.views)).toEqual([]);
  });

  test("a database takes its connection string on a connect page, the team's: refused for a member", async () => {
    await start();
    await link();
    await fromSurface("conecta o banco", "in-1");
    const [delivery] = await list();
    const { view } = await open(delivery?.views[0]?.url ?? "");
    expect(viewConnectPage(view)).toMatchObject({ connector: "database", personal: false, way: "database" });

    const bea = await addMember(f.db, f.org.id, "member", "bea");
    await link(bea.id, "sender-bea");
    await fromSurface("conecta o banco", "in-2", "sender-bea");
    const refused = (await results("offer_connect_app")).at(-1);
    expect(refused?.isError).toBe(true);
    expect(refused?.content).toContain("for admins");
  });

  test("finishing a page ends it and says so in the chat, once", async () => {
    await start();
    await link();
    await fromSurface("conecta uma ia", "in-1");
    const [delivery] = await list();
    const page = await open(delivery?.views[0]?.url ?? "");
    await f.db.delete(surfaceDeliveries);
    await finishConnectView({ db: f.db, pubsub: f.pubsub }, page.secret, page.view, "Claude");
    expect(await codeOf(surfaceViewSession(f.db, page.secret))).toBe("view.gone");
    expect(await codeOf(finishConnectView({ db: f.db }, page.secret, page.view, "Claude"))).toBe("view.gone");
    await drainOutbox(f.db, f.handlers);
    const told = await list();
    expect(told.map((d) => d.text)).toEqual([
      "Claude está conectado. Nada do que você digitou lá passou por esta conversa.",
    ]);
  });
});

describe("approval pages", () => {
  /**
   * A request of the right hand's the surface has no buttons for, waiting on the owner, with its card delivered to
   * their link and its notification, as a surface turn leaves one.
   */
  async function waiting() {
    await start();
    const linkId = await link();
    const lodi = await lodiFor(f.db, f.org.id);
    if (!lodi) throw new Error("no right hand");
    const channel = await openPersonAgentDm(f.db, f.org.id, f.owner.id, lodi.id);
    const [asked] = await f.db
      .insert(approvals)
      .values({
        orgId: f.org.id,
        agentId: lodi.id,
        channelId: channel.id,
        threadRootId: crypto.randomUUID(),
        toolUseId: `tu_${crypto.randomUUID()}`,
        tool: "fixture_deploy",
        scope: "",
        params: { target: "prod" },
        actionHash: crypto.randomUUID(),
        title: "Deploy to prod",
        expiresAt: new Date(Date.now() + 3_600_000),
      })
      .returning();
    if (!asked) throw new Error("no approval");
    const ask = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: channel.id,
      author: { type: "person", userId: f.owner.id },
      body: "publica",
      meta: { via: { kind: "surface", surface: "example chat", linkId } },
    });
    const [run] = await f.db
      .insert(agentRuns)
      .values({
        orgId: f.org.id,
        agentId: lodi.id,
        channelId: channel.id,
        threadRootId: ask.id,
        triggerMessageId: ask.id,
        trigger: "dm",
        hop: 1,
        status: "waiting_approval",
      })
      .returning();
    const card = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: channel.id,
      author: { type: "agent", agentId: lodi.id, runId: run?.id ?? "", hop: 1 },
      body: `Approval request: ${asked.title}`,
      meta: { bodyCode: "approval_request", bodyParams: { title: asked.title }, approvalId: asked.id },
    });
    await f.db.update(approvals).set({ messageId: card.id }).where(eq(approvals.id, asked.id));
    expect(await queueSurfaceDelivery(f.db, f.org.id, card.id)).toBe(true);
    await notifyApproval({ db: f.db, pubsub: f.pubsub }, { ...asked, messageId: card.id }, [f.owner.id]);
    return { linkId, asked };
  }

  test("an approval with no buttons goes out as its page, in place of the app's link", async () => {
    const { asked } = await waiting();
    // An older service gets the card's link to the app, as before.
    const [before] = await list({});
    expect([before?.approval, before?.card?.kind, before?.views]).toEqual([null, "approval", []]);
    const [delivery] = await list();
    expect([delivery?.approval, delivery?.card]).toEqual([null, null]);
    expect(delivery?.views.map((v) => v.kind)).toEqual(["approval"]);

    const page = await open(delivery?.views[0]?.url ?? "");
    const shown = await viewApprovalPage(f.db, page.view);
    expect([shown.approval.id, shown.approval.canDecide, shown.agent, shown.surface]).toEqual([
      asked.id,
      true,
      "Lodi",
      "Example Chat",
    ]);

    const decide = (decision: "approve" | "refuse") =>
      decideViewApproval({ db: f.db, pubsub: f.pubsub }, page.secret, page.view, { decision });
    expect(await decide("approve")).toEqual({ status: "approved" });
    const [decided] = await f.db.select().from(approvals).where(eq(approvals.id, asked.id));
    expect([decided?.status, decided?.decidedByUserId]).toEqual(["approved", f.owner.id]);
    // The page takes one decision.
    expect(await codeOf(surfaceViewSession(f.db, page.secret))).toBe("view.gone");
  });

  test("only someone who may decide it gets its page, and a decided one gets none", async () => {
    const { asked } = await waiting();
    const [delivery] = await list();
    const page = await open(delivery?.views[0]?.url ?? "");
    // Bea reads the channel it was asked in, and may not decide it.
    const bea = await addMember(f.db, f.org.id, "member", "bea");
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: bea.id });
    await f.db.update(approvals).set({ channelId: f.general.id }).where(eq(approvals.id, asked.id));
    const beaLink = await link(bea.id, "sender-bea");
    expect(await getApproval(f.db, bea.id, f.org.id, asked.id)).toMatchObject({ status: "pending", canDecide: false });
    expect(await approvalViewLinks(f.db, f.org.id, { id: beaLink, userId: bea.id }, asked.id, "en")).toEqual([]);
    await f.db.update(approvals).set({ status: "refused" }).where(eq(approvals.id, asked.id));
    expect(await codeOf(surfaceViewSession(f.db, page.secret))).toBe("view.gone");
    expect(
      await approvalViewLinks(f.db, f.org.id, { id: page.view.linkId, userId: f.owner.id }, asked.id, "en"),
    ).toEqual([]);
  });

  test("a nudge carries a page for each request that waits on the person", async () => {
    const { linkId, asked } = await waiting();
    await f.db.delete(surfaceDeliveries);
    const [waits] = await f.db.select().from(notifications).where(eq(notifications.kind, "approval"));
    expect(waits?.waiting).toBe(true);
    await f.db.update(notifications).set({ createdAt: new Date(Date.now() - 3_600_000) });
    await f.db
      .insert(surfaceDeliveries)
      .values({ orgId: f.org.id, linkId, kind: "nudge", messageId: null, messageCreatedAt: null });
    const [nudge] = await list({ pages: true, nudges: true });
    expect(nudge?.kind).toBe("nudge");
    expect(nudge?.views.map((v) => v.kind)).toEqual(["approval"]);
    const page = await open(nudge?.views[0]?.url ?? "");
    expect(page.view.targetId).toBe(asked.id);
    // Without pages, the nudge is as before.
    await f.db
      .insert(surfaceDeliveries)
      .values({ orgId: f.org.id, linkId, kind: "nudge", messageId: null, messageCreatedAt: null });
    const plain = (await list({ nudges: true })).filter((d) => d.kind === "nudge");
    expect(plain.every((d) => d.views.length === 0)).toBe(true);
  });

  test("a request asked in a confidential thread goes on a nudge with no word of its title", async () => {
    const { linkId } = await waiting();
    await f.db.delete(surfaceDeliveries);
    // As `notifyApproval` keeps one from a confidential thread (ADR 0190).
    await f.db
      .update(notifications)
      .set({ latest: { title: "", text: "" }, createdAt: new Date(Date.now() - 3_600_000) });
    await f.db
      .insert(surfaceDeliveries)
      .values({ orgId: f.org.id, linkId, kind: "nudge", messageId: null, messageCreatedAt: null });
    const [nudge] = await list({ pages: true, nudges: true });
    expect(nudge?.views.map((v) => [v.kind, v.title])).toEqual([["approval", "Aprovar ou recusar um pedido"]]);
    expect(JSON.stringify(nudge)).not.toContain("Deploy to prod");
  });
});
