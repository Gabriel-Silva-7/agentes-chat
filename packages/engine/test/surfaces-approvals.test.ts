import { afterEach, expect, test } from "bun:test";
import { createMemoryRateLimiter } from "@agenteschat/adapters";
import { and, eq, schema } from "@agenteschat/db";
import type { ModelRequest } from "@agenteschat/providers";
import {
  type ApprovalLines,
  claimLink,
  confirmLink,
  createOrganization,
  decideSurfaceApproval,
  drainOutbox,
  insertMessage,
  listSurfaceDeliveries,
  lodiFor,
  mailDetail,
  mintLinkCode,
  openPersonAgentDm,
  postFromSurface,
  postPersonMessage,
  queueSurfaceDelivery,
  removeMember,
  SURFACE_APPROVAL_MAX,
  setApprovalLines,
  setApprovalWording,
  setSurface,
  switchLinkWorkspace,
  type ToolSource,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

const { approvals, agentRuns, auditLog, messages, surfaceDeliveries, surfaceLinks } = schema;

const SENDER = "sender-4004";
const SURFACE = { id: "example chat", name: "Example Chat", openUrl: "https://chat.example.com/open?text={text}" };

let f: Fixture;
async function start(options: Parameters<typeof setup>[0] = {}) {
  f = await setup({ rightHand: true, ...options });
  setSurface({ ...SURFACE, only: null });
}
afterEach(async () => {
  setSurface(null);
  setApprovalWording(null);
  setApprovalLines(null);
  await f.close();
});

/** A stand-in for the apps' reading of a request's values, handed in by the server process: each value, a line. */
const valueLines =
  (whole = true): ApprovalLines =>
  (_locale, approval) => ({
    lines: Object.entries(approval.params).map(([key, value]) => `${key}: ${String(value)}`),
    whole,
  });

async function link(userId = f.owner.id, externalId = SENDER) {
  const { code } = await mintLinkCode(f.db, userId, f.org.id);
  const { link } = await claimLink({ db: f.db }, { externalId, display: "+1 555 0100", profileName: null, code });
  await confirmLink({ db: f.db }, userId, link.id);
  // The "linked" notice is not under test here.
  await f.db.delete(surfaceDeliveries);
  return link.id;
}

const fromSurface = (text: string, inboundId: string) =>
  postFromSurface(
    {
      db: f.db,
      pubsub: f.pubsub,
      judge: f.context.judge,
      artifacts: f.artifactDeps,
      voice: null,
      rateLimiter: createMemoryRateLimiter(),
    },
    { externalId: SENDER, inboundId, text, files: [] },
  );

const deps = () => ({ db: f.db, pubsub: f.pubsub });
/** The answer without the link it was decided through, which only the test of several accounts looks at. */
const decide = (approvalId: string, decision: "approve" | "refuse" = "approve", externalId = SENDER) =>
  decideSurfaceApproval(deps(), { externalId, approvalId, decision }).then(({ link: _, ...answer }) => answer);
const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: { code?: string }) => e.code,
  );

const toolResults = async () =>
  (await f.db.select().from(schema.agentRunSteps))
    .filter((s) => s.kind === "tool_result")
    .map((s) => s.data as { name: string; content: string; isError: boolean });

test("a surface turn messages a teammate at once, as a turn in the app does: nothing to approve", async () => {
  await start({
    chatTools: true,
    reply: (req: ModelRequest) => {
      const last = JSON.stringify(req.messages.at(-1)?.content);
      if (last.includes("tool_result")) return { chunks: ["Mandei."] };
      if (last.includes("manda um oi")) {
        return { chunks: [], toolUses: [{ name: "send_dm", input: { person: "bea", text: "Oi, Bea!" } }] };
      }
      return { chunks: ["ok"] };
    },
  });
  const bea = await addMember(f.db, f.org.id, "member", "bea");
  await link();
  const lodi = await lodiFor(f.db, f.org.id);
  if (!lodi) throw new Error("no right hand");
  const sentTo = async () => {
    const dm = await openPersonAgentDm(f.db, f.org.id, bea.id, lodi.id);
    return (await f.db.select().from(messages).where(eq(messages.channelId, dm.id))).map((m) => m.body);
  };

  // In the app first: what the workspace's rules do with it is the measure.
  const mine = await openPersonAgentDm(f.db, f.org.id, f.owner.id, lodi.id);
  await postPersonMessage(deps(), f.owner.id, f.org.id, mine.id, { body: "manda um oi pra bea" });
  await drainOutbox(f.db, f.handlers);
  expect(await f.db.select().from(approvals)).toEqual([]);
  expect(await sentTo()).toEqual(["Oi, Bea!"]);

  const posted = await fromSurface("manda um oi pra bea de novo", "in-1");
  await drainOutbox(f.db, f.handlers);
  expect(await f.db.select().from(approvals)).toEqual([]);
  expect((await toolResults()).filter((r) => r.name === "send_dm").map((r) => r.isError)).toEqual([false, false]);
  expect(await sentTo()).toEqual(["Oi, Bea!", "Oi, Bea!"]);
  const listed = await listSurfaceDeliveries({ ...deps(), artifacts: f.artifactDeps }, 10);
  expect(listed.map((d) => [d.inReplyTo, d.text, d.card, d.approval])).toEqual([
    [posted.messageId, "Mandei.", null, null],
  ]);
});

const merge: ToolSource = {
  name: "fixture",
  tools: async () => [
    {
      name: "github_merge_pull_request",
      description: "Merge a pull request",
      scope: "",
      inputSchema: { type: "object", properties: { pullNumber: { type: "number" } } },
      describe: (input) => ({ title: `Merge pull request #${String(input.pullNumber)}` }),
      execute: async () => ({ content: "merged" }),
    },
  ],
};

test("what the workspace's rules ask is asked on the surface: delivered with the approval, decided there, and the answer follows", async () => {
  await start({
    toolSources: [merge],
    reply: (req: ModelRequest) => {
      const last = JSON.stringify(req.messages.at(-1)?.content);
      if (last.includes("merged")) return { chunks: ["Pronto, está no ar."] };
      if (last.includes("tool_result")) return { chunks: ["Tudo bem, não fiz."] };
      if (last.includes("faz o merge")) {
        return {
          chunks: [],
          toolUses: [
            {
              name: "github_merge_pull_request",
              input: { pullNumber: 42, why: "The pull request passed review and every check, so it is ready." },
            },
          ],
        };
      }
      return { chunks: ["ok"] };
    },
  });
  // The apps' own words for the title, handed in by the server process: here a stand-in that shows what it was given.
  setApprovalWording(
    (locale, approval) => `[${locale}] ${approval.tool} ${JSON.stringify(approval.params.pullNumber)}`,
  );
  setApprovalLines(valueLines());
  await link();
  const posted = await fromSurface("faz o merge do PR 42", "in-1");
  await drainOutbox(f.db, f.handlers);

  const [asked] = await f.db.select().from(approvals);
  if (!asked) throw new Error("no approval");
  // As the app would ask it: nobody named because of the surface.
  expect([asked.status, asked.approvers]).toEqual(["pending", null]);
  const list = () => listSurfaceDeliveries({ ...deps(), artifacts: f.artifactDeps }, 10);
  const [card, ...more] = await list();
  expect(more).toEqual([]);
  expect(card).toMatchObject({
    inReplyTo: posted.messageId,
    locale: "pt-BR",
    // What it will do, then each value it runs with: what the person reads above the two buttons.
    approval: { id: asked.id, title: "[pt-BR] github_merge_pull_request 42\npullNumber: 42" },
    // The line in the person's language, never the stored English one.
    text: "Pedido de aprovação: [pt-BR] github_merge_pull_request 42",
  });
  expect(card?.card?.kind).toBe("approval");
  expect(card?.card?.url).toContain(`/org/${f.org.id}/`);

  expect(await decide(asked.id)).toEqual({ outcome: "approved", orgId: f.org.id });
  const [decided] = await f.db.select().from(approvals);
  expect([decided?.status, decided?.decidedByUserId]).toEqual(["approved", f.owner.id]);
  // Recorded as a decision in the app is, with where it was made.
  const [audit] = await f.db
    .select()
    .from(auditLog)
    .where(and(eq(auditLog.orgId, f.org.id), eq(auditLog.action, "approval.approved")));
  expect(audit).toMatchObject({ actorId: f.owner.id, targetId: asked.id });
  expect(audit?.details).toMatchObject({ tool: "github_merge_pull_request", surface: "example chat" });
  // A second tap does nothing and says so.
  expect(await decide(asked.id)).toEqual({ outcome: "already_decided", orgId: f.org.id });
  expect(await decide(asked.id, "refuse")).toEqual({ outcome: "already_decided", orgId: f.org.id });

  // The run goes on, and what it says arrives like any answer; the decided card offers nothing anymore.
  await drainOutbox(f.db, f.handlers);
  const after = await list();
  expect(after.map((d) => [d.text, d.approval, d.inReplyTo])).toEqual([
    ["Pedido de aprovação: [pt-BR] github_merge_pull_request 42", null, posted.messageId],
    ["Pronto, está no ar.", null, posted.messageId],
  ]);
});

/** A request of the right hand in the owner's DM with it, and its card as a surface turn's run posts it. */
async function request(values: Partial<typeof approvals.$inferInsert> = {}) {
  const lodi = await lodiFor(f.db, f.org.id);
  if (!lodi) throw new Error("no right hand");
  const channel = await openPersonAgentDm(f.db, f.org.id, f.owner.id, lodi.id);
  const [row] = await f.db
    .insert(approvals)
    .values({
      orgId: f.org.id,
      agentId: lodi.id,
      channelId: channel.id,
      threadRootId: crypto.randomUUID(),
      toolUseId: `tu_${crypto.randomUUID()}`,
      tool: "vault_delete",
      scope: "",
      params: { key: "OLD_KEY" },
      actionHash: crypto.randomUUID(),
      title: "Delete the key OLD_KEY",
      detail: '{"key":"OLD_KEY"}',
      expiresAt: new Date(Date.now() + 3_600_000),
      ...values,
    })
    .returning();
  if (!row) throw new Error("no approval");
  return { row, lodi, channel };
}

async function cardOf(asked: Awaited<ReturnType<typeof request>>, linkId: string) {
  const ask = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: asked.channel.id,
    author: { type: "person", userId: f.owner.id },
    body: "apaga a chave antiga",
    meta: { via: { kind: "surface", surface: "example chat", linkId } },
  });
  const [run] = await f.db
    .insert(agentRuns)
    .values({
      orgId: f.org.id,
      agentId: asked.lodi.id,
      channelId: asked.channel.id,
      threadRootId: ask.id,
      triggerMessageId: ask.id,
      trigger: "dm",
      hop: 1,
      status: "waiting_approval",
    })
    .returning();
  const card = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: asked.channel.id,
    author: { type: "agent", agentId: asked.lodi.id, runId: run?.id ?? "", hop: 1 },
    body: `Approval request: ${asked.row.title}`,
    meta: { bodyCode: "approval_request", bodyParams: { title: asked.row.title }, approvalId: asked.row.id },
  });
  expect(await queueSurfaceDelivery(f.db, f.org.id, card.id)).toBe(true);
  return card;
}

const someoneElse = async () => {
  const other = await addMember(f.db, f.org.id, "member", "Approver");
  return { userIds: [other.id], label: "Approver", requestedBy: f.owner.id, requesterDecides: false, required: true };
};

test("a request that waits on someone else carries nothing to decide, and its line is still in the person's language", async () => {
  await start();
  const linkId = await link();
  const asked = await request({ approvers: await someoneElse() });
  await cardOf(asked, linkId);
  const [listed] = await listSurfaceDeliveries(deps(), 10);
  expect(listed?.approval).toBeNull();
  expect(listed?.card?.kind).toBe("approval");
  // No wording handed in (the engine alone): the stored title, inside the person's own line.
  expect(listed?.text).toBe("Pedido de aprovação: Delete the key OLD_KEY");
  expect(JSON.stringify(listed)).not.toContain("surface-page");
});

const firstListed = async () => (await listSurfaceDeliveries(deps(), 10))[0];
const setParams = (id: string, params: Record<string, unknown>) =>
  f.db.update(approvals).set({ params }).where(eq(approvals.id, id));

test("the buttons come only with every value the action runs with, shown whole: otherwise the card and its link", async () => {
  await start();
  const linkId = await link();
  const asked = await request({ params: { key: "OLD_KEY", vault: "billing" } });
  await cardOf(asked, linkId);
  const TITLE = "Delete the key OLD_KEY";

  // Nothing reads the values (the engine alone): a title can't stand for what it would delete.
  const bare = await firstListed();
  expect(bare?.approval).toBeNull();
  expect(bare?.card?.kind).toBe("approval");
  expect(bare?.card?.url).toContain(`/org/${f.org.id}/`);

  setApprovalLines(valueLines());
  const whole = await firstListed();
  expect(whole?.approval).toEqual({ id: asked.row.id, title: `${TITLE}\nkey: OLD_KEY\nvault: billing` });
  // The card's own line stays the one line it was.
  expect(whole?.text).toBe(`Pedido de aprovação: ${TITLE}`);

  // A value the lines leave out (a list of objects, something nested deeper).
  setApprovalLines(valueLines(false));
  expect((await firstListed())?.approval).toBeNull();
  expect((await firstListed())?.card?.kind).toBe("approval");

  // Everything shown fits in what the surface can show, to the character.
  setApprovalLines(valueLines());
  const room = SURFACE_APPROVAL_MAX - `${TITLE}\nkey: `.length;
  await setParams(asked.row.id, { key: "k".repeat(room) });
  expect((await firstListed())?.approval?.title).toHaveLength(SURFACE_APPROVAL_MAX);
  await setParams(asked.row.id, { key: "k".repeat(room + 1) });
  const long = await firstListed();
  expect(long?.approval).toBeNull();
  expect(long?.card).toMatchObject({ kind: "approval" });
  // Still theirs to decide: only where they decide it changed.
  expect(await decide(asked.row.id)).toEqual({ outcome: "approved", orgId: f.org.id });
});

test("two requests waiting on one card are decided in the app: the surface offers buttons for neither", async () => {
  await start();
  const linkId = await link();
  setApprovalLines(valueLines());
  const first = await request();
  const card = await cardOf(first, linkId);
  await f.db.update(approvals).set({ messageId: card.id }).where(eq(approvals.id, first.row.id));
  expect((await firstListed())?.approval?.id).toBe(first.row.id);

  const second = await request({ messageId: card.id, params: { key: "OTHER_KEY" } });
  const both = await firstListed();
  expect(both?.approval).toBeNull();
  expect(both?.card?.kind).toBe("approval");

  // Once the other is settled, the one left is the only thing a tap would answer.
  await f.db.update(approvals).set({ status: "refused" }).where(eq(approvals.id, second.row.id));
  expect((await firstListed())?.approval?.id).toBe(first.row.id);
});

test("an email whose recipients were stored cut is decided in the app, however short the rest", async () => {
  await start();
  const linkId = await link();
  setApprovalLines(valueLines());
  const [mailbox] = await f.db
    .insert(schema.mailAccounts)
    .values({ orgId: f.org.id, provider: "imap", via: "imap", address: "team@example.com" })
    .returning();
  const letter = (to: string[]) => ({
    connectionId: mailbox?.id ?? "",
    tool: "mail_team_send",
    params: {},
    title: "Send email",
    detail: mailDetail({
      from: "team@example.com",
      to,
      cc: [],
      bcc: [],
      subject: "Hi",
      body: "Hello.",
      original: null,
    }),
  });
  const short = await request(letter(["ana@example.com", "bea@example.com"]));
  await cardOf(short, linkId);
  expect((await firstListed())?.approval?.id).toBe(short.row.id);
  await f.db.delete(surfaceDeliveries);

  const many = await request(letter(Array.from({ length: 40 }, (_, i) => `person-${i}@example.com`)));
  await cardOf(many, linkId);
  const listed = await firstListed();
  expect(listed?.approval).toBeNull();
  expect(listed?.card?.kind).toBe("approval");
});

test("a workspace being deleted takes no decision from the surface, as it takes none in the app", async () => {
  await start();
  await link();
  const mine = await request();
  await f.db
    .update(schema.organizations)
    .set({ deletionDueAt: new Date(Date.now() + 86_400_000) })
    .where(eq(schema.organizations.id, f.org.id));
  expect(await codeOf(decide(mine.row.id))).toBe("surface.approval_gone");
  expect(await codeOf(decide(mine.row.id, "refuse"))).toBe("surface.approval_gone");
  expect((await f.db.select().from(approvals).where(eq(approvals.id, mine.row.id)))[0]?.status).toBe("pending");
  // Restored, it is theirs to decide again.
  await f.db.update(schema.organizations).set({ deletionDueAt: null }).where(eq(schema.organizations.id, f.org.id));
  expect(await decide(mine.row.id)).toEqual({ outcome: "approved", orgId: f.org.id });
});

test("only the person whose request it is decides it: someone else's, a made-up id and a stranger all get the same answer", async () => {
  await start();
  await link();
  const theirs = await request({ approvers: await someoneElse() });
  expect(await codeOf(decide(theirs.row.id))).toBe("surface.approval_gone");
  expect(await codeOf(decide(theirs.row.id, "refuse"))).toBe("surface.approval_gone");
  expect(await codeOf(decide(crypto.randomUUID()))).toBe("surface.approval_gone");
  // Decided by its approver meanwhile: still not this sender's, so still the same answer, never its state.
  await f.db.update(approvals).set({ status: "approved" }).where(eq(approvals.id, theirs.row.id));
  expect(await codeOf(decide(theirs.row.id))).toBe("surface.approval_gone");
  expect((await f.db.select().from(approvals))[0]?.decidedByUserId).toBeNull();

  // A sender with no link, and one whose account may not use the surface while it is tried: as posting a message.
  const mine = await request();
  expect(await codeOf(decide(mine.row.id, "approve", "sender-nobody"))).toBe("surface.unlinked");
  setSurface({ ...SURFACE, only: ["someone@example.com"] });
  expect(await codeOf(decide(mine.row.id))).toBe("surface.unlinked");
  setSurface(null);
  expect(await codeOf(decide(mine.row.id))).toBe("surface.unlinked");
  setSurface({ ...SURFACE, only: null });

  // Another member's linked sender can't decide what the owner decides.
  const bea = await addMember(f.db, f.org.id, "member", "bea");
  await link(bea.id, "sender-bea");
  expect(await codeOf(decide(mine.row.id, "approve", "sender-bea"))).toBe("surface.approval_gone");
  expect((await f.db.select().from(approvals).where(eq(approvals.id, mine.row.id)))[0]?.status).toBe("pending");
});

test("a sender linked to several accounts decides as the one account that may: never through another's link", async () => {
  await start();
  const mine = await link();
  const bea = await addMember(f.db, f.org.id, "member", "bea");
  // The same sender, linked to Bea's account too, which is the one it talks to now.
  const hers = await link(bea.id);
  await f.db.update(surfaceLinks).set({ chosenAt: new Date() }).where(eq(surfaceLinks.id, hers));
  const decidedBy = async (id: string) =>
    (await f.db.select().from(approvals).where(eq(approvals.id, id)))[0]?.decidedByUserId;
  const tap = (approvalId: string, externalId = SENDER) =>
    decideSurfaceApproval(deps(), { externalId, approvalId, decision: "approve" });

  // The owner's to decide, and not Bea's: decided as the owner, through the owner's link, though Bea's is current.
  const owners = await request();
  const first = await tap(owners.row.id);
  expect([first.outcome, first.link.id, first.link.userId]).toEqual(["approved", mine, f.owner.id]);
  expect(await decidedBy(owners.row.id)).toBe(f.owner.id);
  const [audit] = await f.db
    .select()
    .from(auditLog)
    .where(and(eq(auditLog.orgId, f.org.id), eq(auditLog.action, "approval.approved")));
  expect(audit).toMatchObject({ actorId: f.owner.id, targetId: owners.row.id });

  // Bea's alone to decide: decided as Bea, never as the owner who shares the sender.
  const beas = await request({
    approvers: { userIds: [bea.id], label: "bea", requestedBy: f.owner.id, requesterDecides: false, required: true },
  });
  const second = await tap(beas.row.id);
  expect([second.outcome, second.link.id, second.link.userId]).toEqual(["approved", hers, bea.id]);
  expect(await decidedBy(beas.row.id)).toBe(bea.id);
  // A second tap reaches the account that decided it.
  expect((await tap(beas.row.id)).outcome).toBe("already_decided");

  // Both may decide it: recorded as the account its card was shown for, whichever is current.
  const either = {
    userIds: [bea.id, f.owner.id],
    label: "",
    requestedBy: null,
    requesterDecides: false,
    required: true,
  };
  for (const shownFor of [mine, hers]) {
    const messageId = crypto.randomUUID();
    const both = await request({ approvers: either, messageId });
    await f.db.insert(surfaceDeliveries).values({ orgId: f.org.id, linkId: shownFor, kind: "reply", messageId });
    expect((await tap(both.row.id)).link.id).toBe(shownFor);
  }

  // Neither account may decide it: the sender they share adds nothing.
  const theirs = await request({ approvers: await someoneElse() });
  expect(await codeOf(tap(theirs.row.id))).toBe("surface.approval_gone");
  expect(await decidedBy(theirs.row.id)).toBeNull();

  // A sender linked to another member alone never decides what only the owner may.
  const carla = await addMember(f.db, f.org.id, "member", "carla");
  await link(carla.id, "sender-carla");
  const open = await request();
  expect(await codeOf(tap(open.row.id, "sender-carla"))).toBe("surface.approval_gone");
  // The owner's link ended: what was the owner's is no longer this sender's, whatever Bea's link is.
  await f.db.delete(surfaceLinks).where(eq(surfaceLinks.id, mine));
  expect(await codeOf(tap(open.row.id))).toBe("surface.approval_gone");
  expect(await decidedBy(open.row.id)).toBeNull();
});

test("refusing, a request that ran out, and one withdrawn meanwhile", async () => {
  await start();
  await link();
  const refused = await request();
  expect(await decide(refused.row.id, "refuse")).toEqual({ outcome: "refused", orgId: f.org.id });
  expect(await decide(refused.row.id, "approve")).toEqual({ outcome: "already_decided", orgId: f.org.id });
  const rowOf = async (id: string) => (await f.db.select().from(approvals).where(eq(approvals.id, id)))[0];
  expect((await rowOf(refused.row.id))?.status).toBe("refused");

  const late = await request({ expiresAt: new Date(Date.now() - 1000) });
  expect(await decide(late.row.id)).toEqual({ outcome: "expired", orgId: f.org.id });
  expect((await rowOf(late.row.id))?.status).toBe("expired");
  expect(await decide(late.row.id)).toEqual({ outcome: "expired", orgId: f.org.id });

  const withdrawn = await request({ status: "canceled" });
  expect(await decide(withdrawn.row.id)).toEqual({ outcome: "expired", orgId: f.org.id });
});

test("it is decided in the approval's own workspace, whichever one the link answers in by then, while the person is in it", async () => {
  await start();
  const linkId = await link();
  const here = await request();
  const { organization: beta } = await createOrganization(f.db, f.owner.id, { name: "Beta", context: "Beta." });
  await switchLinkWorkspace({ db: f.db }, { userId: f.owner.id }, linkId, beta.id);
  expect(await decide(here.row.id)).toEqual({ outcome: "approved", orgId: f.org.id });
  expect((await f.db.select().from(surfaceLinks))[0]?.orgId).toBe(beta.id);

  // Out of the workspace: nothing of it is theirs to decide.
  const bea = await addMember(f.db, f.org.id, "admin", "bea");
  await link(bea.id, "sender-bea");
  const open = await request();
  await removeMember(f.db, f.owner.id, f.org.id, bea.id);
  expect(await codeOf(decide(open.row.id, "approve", "sender-bea"))).toBe("surface.approval_gone");
});
