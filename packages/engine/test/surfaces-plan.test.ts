import { afterEach, beforeEach, expect, test } from "bun:test";
import { createMemoryRateLimiter } from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import {
  claimLink,
  confirmLink,
  drainOutbox,
  listSurfaceDeliveries,
  mintLinkCode,
  openSurfaceView,
  postFromSurface,
  SURFACE_PLAN_JOB,
  setBillingHold,
  setSurface,
  surfacePlanStarted,
  takeDeliveries,
} from "../src";
import { STANDING_CACHE_MS } from "../src/cache";
import { addMember, type Fixture, setup } from "./fixtures";

const { surfaceDeliveries, outbox, users } = schema;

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

const OWNER = "sender-4004";

async function link(userId = f.owner.id, externalId = OWNER) {
  const { code } = await mintLinkCode(f.db, userId, f.org.id);
  const { link } = await claimLink({ db: f.db }, { externalId, display: "+1 555 0100", profileName: "Ana", code });
  await confirmLink({ db: f.db }, userId, link.id);
  await f.db.delete(surfaceDeliveries);
}

let inbound = 0;
async function say(text: string, externalId = OWNER) {
  const posted = await postFromSurface(
    {
      db: f.db,
      pubsub: f.pubsub,
      judge: f.context.judge,
      artifacts: f.artifactDeps,
      voice: null,
      rateLimiter: createMemoryRateLimiter(),
    },
    { externalId, inboundId: `in-${++inbound}`, text, files: [] },
  );
  await drainOutbox(f.db, f.handlers);
  return posted.messageId;
}

const deps = () => ({ db: f.db, pubsub: f.pubsub });
/** What the service lists now, each then closed as sent. */
async function listed(plans: boolean) {
  const out = await listSurfaceDeliveries(deps(), 50, { plans, unprompted: true });
  if (out.length > 0) await takeDeliveries(deps(), { sent: out.map((d) => d.id), unsent: [] });
  return out;
}
const hold = (to: "payment" | null) => setBillingHold(deps(), f.org.id, to);

test("on a billing hold each message from the chat gets its card, in the person's words, with the plan view only for who may pay", async () => {
  await link();
  await hold("payment");
  await say("Oi");
  // An older service: the card, with no view of a kind it can't read.
  const old = await listSurfaceDeliveries(deps(), 50, {});
  expect(old.map((d) => [d.planHold, d.text, d.views])).toEqual([
    [true, `Guardei sua mensagem. Escolha um plano para ${f.org.name} e eu respondo aqui mesmo.`, []],
  ]);
  const [card] = await listed(true);
  expect(card?.views).toEqual([
    { kind: "plan", title: `Plano de ${f.org.name}`, url: expect.stringMatching(/\/v#t=[\w-]{20,}$/) },
  ]);
  // Within the 6 hours that keep a card from repeating in the app, the chat gets one again, with a new link.
  await say("Tem alguém aí?");
  const [again] = await listed(true);
  expect(again).toMatchObject({ planHold: true, views: [{ kind: "plan" }] });
  expect(again?.views[0]?.url).not.toBe(card?.views[0]?.url);
  // It moves money, so it opens once: a forwarded link never opens a second page.
  const token = (card?.views[0]?.url ?? "").split("#t=")[1] ?? "";
  await openSurfaceView(f.db, token);
  await expect(openSurfaceView(f.db, token)).rejects.toMatchObject({ code: "view.opened" });

  // A member who may not pay is told who can, and gets no plan view.
  const member = await addMember(f.db, f.org.id, "member", "Bruno");
  await f.db.update(users).set({ locale: "en" }).where(eq(users.id, member.id));
  await link(member.id, "sender-5005");
  await say("Oi", "sender-5005");
  expect((await listed(true)).map((d) => [d.planHold, d.text, d.views])).toEqual([
    [
      true,
      `I kept your message. I'll answer it here once an owner or admin gives ${f.org.name} a plan in the app.`,
      [],
    ],
  ]);
});

test("paying: the chat hears the plan started, and the message it kept is answered there, quoting it", async () => {
  await link();
  await hold("payment");
  const kept = await say("What's on today?");
  await listed(true);
  await hold(null);
  // Not before every process's cached standing has seen the lift, or the answer would meet the hold again.
  await drainOutbox(f.db, f.handlers);
  expect(await listed(true)).toEqual([]);
  await drainOutbox(f.db, f.handlers, { now: new Date(Date.now() + STANDING_CACHE_MS + 1_500) });
  const out = await listed(true);
  expect(out.map((d) => [d.text, d.inReplyTo, d.planHold])).toEqual([
    [`Tudo pronto em ${f.org.name}.`, null, false],
    [expect.stringContaining("What's on today?"), kept, false],
  ]);
  // Once: the job is never tried again.
  const [job] = await f.db.select().from(outbox).where(eq(outbox.kind, SURFACE_PLAN_JOB));
  expect(job).toMatchObject({ maxAttempts: 1, payload: { first: true } });
});

test("paying with no AI to answer: the line says to connect one in the app", async () => {
  await link();
  await hold("payment");
  await say("What's on today?");
  await listed(true);
  await hold(null);
  await f.db.delete(outbox).where(eq(outbox.kind, SURFACE_PLAN_JOB));
  const noAi = { ...f.gateway, hasModelCredential: async () => false };
  await surfacePlanStarted({ ...f.jobDeps, gateway: noAi }, f.org.id, false);
  const out = await listed(true);
  expect(out.map((d) => [d.text, d.inReplyTo])).toEqual([
    [`Conecte uma IA a ${f.org.name} no app e eu respondo aqui: http://localhost:3000/org/${f.org.id}`, null],
  ]);
});

test("a card still waiting when the hold lifts is dropped: it would ask for a plan the workspace already has", async () => {
  await link();
  await hold("payment");
  await say("Oi");
  await hold(null);
  expect(await listed(true)).toEqual([]);
  expect(await f.db.select({ outcome: surfaceDeliveries.outcome }).from(surfaceDeliveries)).toEqual([
    { outcome: "dropped" },
  ]);
});

test("no surface: lifting a hold queues nothing for it", async () => {
  setSurface(null);
  await hold("payment");
  await hold(null);
  expect(await f.db.select().from(outbox).where(eq(outbox.kind, SURFACE_PLAN_JOB))).toEqual([]);
});
