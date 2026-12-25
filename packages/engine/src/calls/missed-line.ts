import { and, type Executor, eq, isNull, schema } from "@agenteschat/db";
import { serverText } from "@agenteschat/i18n";
import { splitAtRule } from "../format";
import { insertMessageWithRuns, type MessageView, messageView } from "../messages";
import { pushStrings } from "../push/messages";
import { personLocale } from "../requester";
import { personName } from "./calls";
import type { CallMissedLine } from "./types";

const { agents, calls, callParticipants, channels, messages, users } = schema;

type AgentRing = schema.AgentRing;

/**
 * As a direct call ends, one line in its conversation when the person it rang never came in: nobody's words, stored as
 * the caller's only because a message has an author. Written at the end and not at the miss, so someone who answers
 * later in the same call never has one; between two people the miss is what ends the call. It stands where the ring was
 * missed, before what was written since. Nobody declined, no guest (the conversation isn't theirs) and no channel's call
 * leaves one.
 *
 * The notice keeps it from every unread count, preview, search and notification (`QUIET_NOTICES`). It has no `text`:
 * apps from before this kind draw a notice they don't know as "Notice for …", and one with no text as its body.
 */
export async function writeMissedLine(
  db: Executor,
  call: Pick<typeof calls.$inferSelect, "id" | "orgId" | "channelId" | "startedByUserId">,
): Promise<MessageView | null> {
  const [missed] = await db
    .select({
      id: users.id,
      name: users.name,
      from: callParticipants.invitedByUserId,
      at: callParticipants.updatedAt,
    })
    .from(callParticipants)
    .innerJoin(users, eq(users.id, callParticipants.userId))
    .innerJoin(channels, and(eq(channels.id, call.channelId), eq(channels.kind, "dm")))
    .where(
      and(
        eq(callParticipants.callId, call.id),
        eq(callParticipants.state, "missed"),
        eq(callParticipants.guest, false),
        isNull(callParticipants.joinedAt),
      ),
    );
  const from = missed?.from ?? call.startedByUserId;
  if (!missed || !from) return null;
  const line: CallMissedLine = {
    v: 1,
    callId: call.id,
    from: { kind: "person", id: from, name: await personName(db, from) },
    to: { kind: "person", id: missed.id, name: missed.name },
  };
  const { message } = await insertMessageWithRuns(
    db,
    {
      orgId: call.orgId,
      channelId: call.channelId,
      author: { type: "person", userId: from },
      body: serverText(await personLocale(db, missed.id), "chat.body.call_missed"),
      origin: "system",
      createdAt: missed.at,
      meta: { bodyCode: "call_missed", callMissed: line, notice: { kind: "call_missed" } },
    },
    { startRuns: false, deliver: false, handled: true },
  );
  return messageView(message);
}

/** Why an agent calls someone, in their language: said to be urgent, for whoever asked it to, or just why. */
export async function agentRingLine(db: Executor, ring: Pick<AgentRing, "personId" | "askedBy" | "reason" | "words">) {
  const { personId, askedBy, reason, words } = ring;
  if (askedBy === personId || (!askedBy && words)) return reason;
  const strings = pushStrings(await personLocale(db, personId));
  if (!askedBy) return strings.callUrgent(reason);
  const by = await personName(db, askedBy);
  return by ? `${strings.onBehalfOf(by)}: ${reason}` : reason;
}

/**
 * What an agent called to say, written in its conversation with that person instead. `missed`: how its ring ended, which
 * told them already, so the message notifies nobody (`quietForPeople`); with no ring it does, as any an agent sends them.
 * Null: the same work wrote the same there before.
 */
export async function writeAgentWords(
  db: Executor,
  at: { orgId: string; channelId: string; agentId: string },
  ring: Pick<AgentRing, "message" | "meta" | "runId">,
  missed?: CallMissedLine,
): Promise<MessageView | null> {
  const body = splitAtRule(ring.message).filter(Boolean).join("\n\n");
  const [before] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.orgId, at.orgId),
        eq(messages.channelId, at.channelId),
        eq(messages.agentRunId, ring.runId),
        eq(messages.body, body),
      ),
    )
    .limit(1);
  if (before) return null;
  const { message } = await insertMessageWithRuns(
    db,
    {
      orgId: at.orgId,
      channelId: at.channelId,
      author: { type: "agent", agentId: at.agentId, runId: ring.runId, hop: 1 },
      body,
      meta: { ...ring.meta, ...(missed ? { callMissed: missed } : {}) },
    },
    { startRuns: false, deliver: false, handled: true },
  );
  return messageView(message);
}

/** As a call an agent started ends without its first words given to it: they are left in the conversation, once. */
export async function leaveAgentWords(
  db: Executor,
  call: Pick<typeof calls.$inferSelect, "id" | "orgId" | "channelId" | "startedByAgentId" | "agentRing">,
): Promise<MessageView | null> {
  const { agentRing: ring, startedByAgentId: agentId } = call;
  if (!ring || ring.saidAt || !agentId) return null;
  const [agent] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, agentId));
  const [to] = await db
    .select({ name: users.name, state: callParticipants.state, joinedAt: callParticipants.joinedAt })
    .from(callParticipants)
    .innerJoin(users, eq(users.id, callParticipants.userId))
    .where(and(eq(callParticipants.callId, call.id), eq(callParticipants.userId, ring.personId)));
  const how = !to?.joinedAt && (to?.state === "missed" || to?.state === "declined") ? to.state : null;
  return writeAgentWords(
    db,
    { ...call, agentId },
    ring,
    how && to
      ? {
          v: 1,
          callId: call.id,
          from: { kind: "agent", id: agentId, name: agent?.name ?? "" },
          to: { kind: "person", id: ring.personId, name: to.name },
          how,
          reason: await agentRingLine(db, ring),
          ...(ring.words ? { words: ring.words } : {}),
        }
      : undefined,
  );
}
