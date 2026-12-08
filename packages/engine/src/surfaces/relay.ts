import { and, count, type Database, type Executor, eq, gt, isNull, schema, sql } from "@agenteschat/db";
import { serverText } from "@agenteschat/i18n";
import type { AppLocale } from "@agenteschat/i18n/locale";
import { can, getMembership } from "../organizations";
import { personLocale } from "../requester";
import { lodiFor } from "../right-hand-proactive";
import { surfaceAllowed, surfaceOn } from "./config";
import { insertReply } from "./deliveries";
import { activeLinkOf } from "./links";

/**
 * A message the right hand sends a teammate with `send_dm`'s `outside_chat` (ADR 0187 §13): asked for in so many words,
 * it also goes to the teammate's linked outside chat, as an unprompted delivery the service lists as `relay`.
 */

const { surfaceDeliveries, surfaceLinks, messages, users } = schema;

/** From one person to one teammate a day: a message and a follow-up or two, never a running conversation. */
export const RELAY_PER_PAIR_DAY = 3;
/** To one teammate a day from the whole workspace: their chat stays theirs, and the rest waits in the app. */
export const RELAY_PER_RECIPIENT_DAY = 10;
const DAY_MS = 24 * 3600_000;

export type RelayRefusal = "unlinked" | "requester" | "pair_limit" | "recipient_limit";
export type RelayPlan = { linkId: string; locale: AppLocale } | { refused: RelayRefusal; locale: AppLocale };

/**
 * Whether a message from `requesterId` to `recipientId` may also go to the recipient's outside chat: their active link
 * on an account allowed to use the surface, the right hand allowed to talk to them, the requester one who may write
 * to them in the app, and the day's limits not reached. Every refusal leaves the message in the app, as without it.
 */
export async function planSurfaceRelay(
  db: Database,
  input: { orgId: string; requesterId: string; recipientId: string },
): Promise<RelayPlan> {
  const locale = await personLocale(db, input.recipientId);
  const refused = (why: RelayRefusal): RelayPlan => ({ refused: why, locale });
  const link = surfaceOn() ? await activeLinkOf(db, input.recipientId) : null;
  const [person] = link
    ? await db.select({ email: users.email }).from(users).where(eq(users.id, input.recipientId))
    : [];
  const requester = await getMembership(db, input.requesterId, input.orgId);
  if (!requester || !can(requester, "post")) return refused("requester");
  if (
    !link ||
    !person ||
    !surfaceAllowed(person.email) ||
    !(await getMembership(db, input.recipientId, input.orgId)) ||
    !(await lodiFor(db, input.orgId, input.recipientId))
  ) {
    return refused("unlinked");
  }
  const over = await relayLimit(db, input.recipientId, input.requesterId);
  return over ? refused(over) : { linkId: link.id, locale };
}

/** Which of the day's limits a relay from `requesterId` to `recipientId` would pass, if any. */
async function relayLimit(db: Executor, recipientId: string, requesterId: string): Promise<RelayRefusal | null> {
  // Every relay queued in the last day to the recipient, on any link of theirs and from any workspace, sent or not.
  const [sent] = await db
    .select({
      all: count(),
      pair: sql<number>`count(*) filter (where ${messages.meta} -> 'surfaceRelay' ->> 'byUserId' = ${requesterId})`,
    })
    .from(surfaceDeliveries)
    .innerJoin(surfaceLinks, eq(surfaceLinks.id, surfaceDeliveries.linkId))
    .innerJoin(
      messages,
      and(
        eq(messages.orgId, surfaceDeliveries.orgId),
        eq(messages.id, surfaceDeliveries.messageId),
        sql`${messages.createdAt} >= ${surfaceDeliveries.messageCreatedAt}`,
        sql`${messages.createdAt} < ${surfaceDeliveries.messageCreatedAt} + interval '1 millisecond'`,
      ),
    )
    .where(
      and(
        eq(surfaceLinks.userId, recipientId),
        eq(surfaceDeliveries.kind, "reply"),
        isNull(surfaceDeliveries.inReplyTo),
        gt(surfaceDeliveries.createdAt, new Date(Date.now() - DAY_MS)),
        sql`${messages.meta} ? 'surfaceRelay'`,
      ),
    );
  if (Number(sent?.pair ?? 0) >= RELAY_PER_PAIR_DAY) return "pair_limit";
  if (Number(sent?.all ?? 0) >= RELAY_PER_RECIPIENT_DAY) return "recipient_limit";
  return null;
}

/** The line a relayed message starts with, in the recipient's language, in the app and on the surface alike. */
export const relayLine = (locale: AppLocale, requesterName: string) =>
  serverText(locale, "chat.body.surfaceRelay", { name: requesterName });

/**
 * The relay's delivery, written before the message's `notifications.message` job, which then leaves it alone. The
 * day's limits are counted again under a lock on the recipient, so runs relaying to them at once can't pass them.
 */
export async function queueSurfaceRelay(
  db: Database,
  input: {
    orgId: string;
    linkId: string;
    requesterId: string;
    recipientId: string;
    message: { id: string; createdAt: Date };
  },
): Promise<{ deliveryId: string | null } | { refused: RelayRefusal }> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`surface-relay:${input.recipientId}`}))`);
    const over = await relayLimit(tx, input.recipientId, input.requesterId);
    if (over) return { refused: over };
    return {
      deliveryId: await insertReply(tx, {
        orgId: input.orgId,
        linkId: input.linkId,
        message: input.message,
        inReplyTo: null,
      }),
    };
  });
}

export type RelayOutcome = "sent" | "unsent" | "waiting";

/**
 * What became of a relay within `waitMs`: the service polls every second or so, so most are settled by then. `sent`
 * (the message or its notice went out), `unsent` (the service refused it, as for a teammate who sent its stop word,
 * or it fell back to the app), `waiting` (not taken yet: it still goes out, or falls back to the app).
 */
export async function relayOutcome(db: Database, deliveryId: string, waitMs: number): Promise<RelayOutcome> {
  const until = Date.now() + waitMs;
  for (;;) {
    const [row] = await db
      .select({ outcome: surfaceDeliveries.outcome })
      .from(surfaceDeliveries)
      .where(eq(surfaceDeliveries.id, deliveryId));
    if (row?.outcome) return row.outcome === "sent" ? "sent" : "unsent";
    if (Date.now() >= until) return "waiting";
    await Bun.sleep(Math.min(1000, Math.max(0, until - Date.now())));
  }
}
