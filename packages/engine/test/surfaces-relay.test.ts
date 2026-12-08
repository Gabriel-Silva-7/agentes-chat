import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq, schema } from "@agenteschat/db";
import {
  claimLink,
  confirmLink,
  createChatToolSource,
  drainOutbox,
  insertMessage,
  listSurfaceDeliveries,
  lodiFor,
  mintLinkCode,
  openPersonAgentDm,
  RELAY_PER_PAIR_DAY,
  RELAY_PER_RECIPIENT_DAY,
  relayOutcome,
  SEND_DM_TOOL,
  setSurface,
  type ToolContext,
  type ToolDefinition,
  takeDeliveries,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

const { surfaceDeliveries, agentRuns, messages, notifications, users } = schema;

let f: Fixture;
beforeEach(async () => {
  f = await setup({ rightHand: true });
  setSurface({
    id: "example chat",
    name: "Example Chat",
    openUrl: "https://chat.example.com/open?text={text}",
    only: null,
  });
});
afterEach(async () => {
  setSurface(null);
  await f.close();
});

async function lodi() {
  const agent = await lodiFor(f.db, f.org.id);
  if (!agent) throw new Error("no right hand");
  return agent;
}

async function link(userId: string, externalId: string) {
  const { code } = await mintLinkCode(f.db, userId, f.org.id);
  const { link } = await claimLink({ db: f.db }, { externalId, display: "+1 555 0100", profileName: "Bia", code });
  await confirmLink({ db: f.db }, userId, link.id);
  await f.db.delete(surfaceDeliveries);
}

/** A run of `agentId` started by `userId`'s message in their DM with it, as a tool sees it. */
async function turnOf(userId: string, agentId: string): Promise<ToolContext> {
  const dm = await openPersonAgentDm(f.db, f.org.id, userId, agentId);
  const asked = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: dm.id,
    author: { type: "person", userId },
    body: "manda no Example Chat dela: a reunião ficou para as 10h",
  });
  const [run] = await f.db
    .insert(agentRuns)
    .values({
      orgId: f.org.id,
      agentId,
      channelId: dm.id,
      threadRootId: asked.id,
      triggerMessageId: asked.id,
      trigger: "dm",
      hop: 1,
      status: "running",
    })
    .returning();
  if (!run) throw new Error("no run");
  return {
    db: f.db,
    orgId: f.org.id,
    agentId,
    runId: run.id,
    channelId: dm.id,
    threadRootId: asked.id,
    triggerMessageId: asked.id,
  };
}

const source = () => createChatToolSource({ artifacts: f.artifactDeps, relayWaitMs: 0 });

async function sendDm(ctx: ToolContext): Promise<ToolDefinition> {
  const tool = (await source().tools(ctx)).find((t) => t.name === SEND_DM_TOOL);
  if (!tool) throw new Error("no send_dm");
  return tool;
}

async function relay(from: string, to: string, outside = true) {
  const ctx = await turnOf(from, (await lodi()).id);
  return (await sendDm(ctx)).execute({ person: to, text: "a reunião ficou para as 10h", outside_chat: outside }, ctx);
}

const messageIdOf = (out: { data?: unknown }) => (out.data as { message: { id: string } }).message.id;

const props = (tool: ToolDefinition) => Object.keys(tool.inputSchema.properties as object);

test("outside_chat is the right hand's alone, and only while a surface is bridged", async () => {
  const bia = await addMember(f.db, f.org.id, "member", "Bia Souza");
  expect(props(await sendDm(await turnOf(bia.id, (await lodi()).id)))).toContain("outside_chat");
  expect(props(await sendDm(await turnOf(bia.id, f.agent.id)))).not.toContain("outside_chat");
  setSurface(null);
  expect(props(await sendDm(await turnOf(bia.id, (await lodi()).id)))).not.toContain("outside_chat");
});

test("asked in so many words: the message reaches the linked teammate's chat as a relay, in her language, and the app stays quiet unless it isn't sent", async () => {
  const bia = await addMember(f.db, f.org.id, "member", "Bia Souza");
  await f.db.update(users).set({ locale: "pt-BR" }).where(eq(users.id, bia.id));
  await link(bia.id, "sender-bia");

  const out = await relay(f.owner.id, "bia");
  expect(out.isError).toBeFalsy();
  expect(out.content).toContain("on its way to Bia Souza's Example Chat chat");
  const [sent] = await f.db
    .select()
    .from(messages)
    .where(eq(messages.id, messageIdOf(out)));
  expect(sent?.body).toBe(`${f.owner.name} pediu para eu te dizer:\n\na reunião ficou para as 10h`);
  expect(sent?.meta.surfaceRelay).toEqual({ byUserId: f.owner.id });

  // The message's job finds the relay's row: no in-app notification while the service may send it.
  await drainOutbox(f.db, f.handlers);
  const dmNotes = () =>
    f.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.userId, bia.id), eq(notifications.kind, "dm")));
  expect(await dmNotes()).toHaveLength(0);

  // Listed only to a service that takes unprompted deliveries, as a relay naming who asked.
  expect(await listSurfaceDeliveries({ db: f.db }, 50)).toHaveLength(0);
  const [listed] = await listSurfaceDeliveries({ db: f.db }, 50, { unprompted: true });
  expect(listed).toMatchObject({
    kind: "relay",
    unprompted: true,
    inReplyTo: null,
    orgName: f.org.name,
    locale: "pt-BR",
    relay: { from: f.owner.name },
    text: sent?.body,
  });

  // The service refuses it (her stop word): she hears of it in the app, and the right hand would say so.
  await takeDeliveries({ db: f.db }, { sent: [], unsent: [String(listed?.id)] });
  expect(await relayOutcome(f.db, String(listed?.id), 0)).toBe("unsent");
  expect(await dmNotes()).toHaveLength(1);
});

test("a relay the service sent is told as sent", async () => {
  const bia = await addMember(f.db, f.org.id, "member", "Bia Souza");
  await link(bia.id, "sender-bia");
  await relay(f.owner.id, "bia");
  const [row] = await f.db.select().from(surfaceDeliveries);
  await takeDeliveries({ db: f.db }, { sent: [String(row?.id)], unsent: [] });
  expect(await relayOutcome(f.db, String(row?.id), 0)).toBe("sent");
});

test("without the flag, or with no linked chat, the message stays in the app as today", async () => {
  const bia = await addMember(f.db, f.org.id, "member", "Bia Souza");
  await link(bia.id, "sender-bia");
  const plain = await relay(f.owner.id, "bia", false);
  expect(plain.content).not.toContain("Example Chat");
  expect(await f.db.select().from(surfaceDeliveries)).toHaveLength(0);

  const caio = await addMember(f.db, f.org.id, "member", "Caio Lima");
  await f.db.update(users).set({ locale: "en" }).where(eq(users.id, caio.id));
  const unlinked = await relay(f.owner.id, "caio");
  expect(unlinked.content).toContain("Caio Lima has no linked chat you may reach, so it is only in the app");
  expect(await f.db.select().from(surfaceDeliveries)).toHaveLength(0);
  const [sent] = await f.db
    .select()
    .from(messages)
    .where(eq(messages.id, messageIdOf(unlinked)));
  expect(sent?.meta.surfaceRelay).toBeUndefined();
  // The line naming who asked is there all the same, in the app.
  expect(sent?.body).toStartWith(`${f.owner.name} asked me to tell you:`);
});

test("the day's limits: a few from one person, a few more from everyone, then only the app", async () => {
  const bia = await addMember(f.db, f.org.id, "member", "Bia Souza");
  await link(bia.id, "sender-bia");
  for (let i = 0; i < RELAY_PER_PAIR_DAY; i++) expect((await relay(f.owner.id, "bia")).content).toContain("on its way");
  expect((await relay(f.owner.id, "bia")).content).toContain(
    `limit there (${RELAY_PER_PAIR_DAY} a day from the same person)`,
  );

  let queued = RELAY_PER_PAIR_DAY;
  let last = "";
  for (let n = 0; queued <= RELAY_PER_RECIPIENT_DAY; n++) {
    const someone = await addMember(f.db, f.org.id, "member", `Colleague ${n}`);
    for (let i = 0; i < RELAY_PER_PAIR_DAY && queued <= RELAY_PER_RECIPIENT_DAY; i++) {
      last = String((await relay(someone.id, "bia")).content);
      queued++;
    }
  }
  expect(last).toContain(`limit there (${RELAY_PER_RECIPIENT_DAY} a day for each person)`);
  expect(await f.db.select().from(surfaceDeliveries)).toHaveLength(RELAY_PER_RECIPIENT_DAY);
});
