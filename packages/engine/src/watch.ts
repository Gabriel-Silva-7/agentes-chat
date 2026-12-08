import { and, type Database, desc, eq, inArray, isNull, schema } from "@agenteschat/db";
import { serverText } from "@agenteschat/i18n";
import { type AgentPresence, type AgentStatusLine, agentStatuses } from "./agent-status";
import type { AgentAppearance } from "./appearance";
import { canTalkTo, REACH_COLUMNS, speakerOf } from "./audience";
import { type LiveActivityItem, liveActivityStateOf, liveActivityStepWords } from "./live-activity";
import { listMemberships } from "./organizations";
import type { PushLocale } from "./push-messages";
import { accountClosed } from "./standing";

const { agents, approvals } = schema;

/**
 * What the Apple Watch app shows (ADR 0279), in one read: the requests waiting on the person and the work they are
 * behind, in every workspace they read (the Live Activity's own list, `liveActivityStateOf`, so the wrist and the
 * Dynamic Island never disagree), and the agents they can talk to. Lines come worded in the person's language; faces
 * come as their look (color and eyes), which the watch draws itself from the same rules as the apps.
 */
export interface WatchSnapshot {
  v: 1;
  /** When it was read (ms since the epoch): the watch counts its timers from the server's clock. */
  at: number;
  /** Requests waiting on the person first, then the latest work (one per agent, as the Live Activity). */
  now: WatchItem[];
  /** The agents the person can talk to: at work first, then the ones active most recently. */
  team: WatchAgent[];
  /** The person's workspaces; the watch names one only when there are several. */
  orgs: { id: string; name: string }[];
}

/** An agent's look as the watch draws it: a preset color or "#rrggbb", and its eye style. */
export interface WatchLook {
  color: string;
  eyes: string;
}

export interface WatchItem {
  kind: LiveActivityItem["kind"];
  agentId: string;
  agentName: string;
  orgId: string;
  /** "#channel", or the workspace's name. */
  where: string;
  channelId: string | null;
  threadId: string | null;
  messageId: string | null;
  /** Since when (ms since the epoch): a run's start, a request's making. */
  since: number;
  /** A paused run's: when it runs again (ms since the epoch); null otherwise or when unknown. */
  resumesAt: number | null;
  /** The agent's line, in the person's language. */
  line: string;
  look: WatchLook;
  /** An approval waiting on the person: what to decide, so the watch decides it on the spot. */
  approval: WatchApproval | null;
}

export interface WatchApproval {
  id: string;
  /** What will run, in the tool's words ("Merge PR #42 into main"). */
  title: string;
  /** The agent's reason (ADR 0053), shown above the decision. */
  why: string;
  expiresAt: number;
}

export interface WatchAgent {
  id: string;
  orgId: string;
  name: string;
  role: string;
  look: WatchLook;
  presence: AgentPresence;
  working: boolean;
  /** What it does now, in the person's language; null when nothing is on. */
  line: string | null;
  /** Its last activity (ms since the epoch); null when it never worked. */
  activeAt: number | null;
}

/** Agents listed per workspace: a wrist shows a handful, the rest is a scroll away. */
export const WATCH_TEAM_MAX = 24;
/** Requests and work shown: the same rule as the island's, with room for a longer list. */
export const WATCH_NOW_MAX = 12;

const DEFAULT_LOOK: WatchLook = { color: "sky", eyes: "round" };

const lookOf = (a: AgentAppearance | null | undefined): WatchLook =>
  a ? { color: a.color || DEFAULT_LOOK.color, eyes: a.eyes || DEFAULT_LOOK.eyes } : DEFAULT_LOOK;

const clip = (s: string, max: number) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
};

/** An agent's status line in `locale`, as the apps word it (`presence.agent.*`); null when it says nothing. */
export function watchStatusLine(locale: PushLocale, status: AgentStatusLine | null): string | null {
  if (!status) return null;
  if (status.by === "self") return status.text ? clip(status.text, 100) : null;
  if (!status.kind) return null;
  const words = serverText(locale, `presence.agent.${status.kind}`, { subject: status.subject ?? "" });
  return words === `presence.agent.${status.kind}` ? null : clip(words, 100);
}

/**
 * The approvals behind the requests shown: the card each notification points to (its message), else the agent's
 * newest one pending in that conversation.
 */
async function approvalsOf(db: Database, items: LiveActivityItem[]): Promise<Map<LiveActivityItem, WatchApproval>> {
  const asked = items.filter((i) => i.kind === "approval");
  const out = new Map<LiveActivityItem, WatchApproval>();
  if (asked.length === 0) return out;
  const rows = await db
    .select({
      id: approvals.id,
      agentId: approvals.agentId,
      channelId: approvals.channelId,
      messageId: approvals.messageId,
      title: approvals.title,
      why: approvals.why,
      detail: approvals.detail,
      expiresAt: approvals.expiresAt,
    })
    .from(approvals)
    .where(
      and(
        inArray(
          approvals.agentId,
          asked.map((i) => i.agentId),
        ),
        eq(approvals.status, "pending"),
      ),
    )
    .orderBy(desc(approvals.createdAt))
    .limit(200);
  for (const item of asked) {
    const row =
      rows.find((r) => item.messageId !== null && r.messageId === item.messageId) ??
      rows.find((r) => r.agentId === item.agentId && (item.channelId === null || r.channelId === item.channelId));
    if (!row) continue;
    out.set(item, {
      id: row.id,
      title: clip(row.title, 160),
      why: clip(row.why || row.detail, 400),
      expiresAt: row.expiresAt.getTime(),
    });
  }
  return out;
}

/** What `userId`'s watch shows now, worded in `locale`. Empty for a closed account. */
export async function watchSnapshotOf(
  db: Database,
  userId: string,
  locale: PushLocale,
  now = new Date(),
): Promise<WatchSnapshot> {
  const empty: WatchSnapshot = { v: 1, at: now.getTime(), now: [], team: [], orgs: [] };
  if (await accountClosed(db, userId)) return empty;
  const memberships = (await listMemberships(db, userId)).filter((m) => m.permissions.has("read"));
  if (memberships.length === 0) return empty;
  const orgIds = memberships.map((m) => m.orgId);

  const [state, rows, statuses] = await Promise.all([
    liveActivityStateOf(db, userId, now),
    db
      .select({
        id: agents.id,
        orgId: agents.orgId,
        name: agents.name,
        role: agents.role,
        appearance: agents.appearance,
        ...REACH_COLUMNS,
      })
      .from(agents)
      .where(and(inArray(agents.orgId, orgIds), isNull(agents.archivedAt), isNull(agents.deletedAt))),
    Promise.all(memberships.map((m) => agentStatuses(db, userId, m.orgId, now).catch(() => []))),
  ]);

  const byId = new Map(rows.map((a) => [a.id, a]));
  const shown = state.items.slice(0, WATCH_NOW_MAX);
  const decisions = await approvalsOf(db, shown);
  const nowItems: WatchItem[] = shown.map((item) => ({
    kind: item.kind,
    agentId: item.agentId,
    agentName: clip(item.agentName, 40),
    orgId: item.orgId,
    where: clip(item.where, 40),
    channelId: item.channelId,
    threadId: item.threadId,
    messageId: item.messageId,
    since: item.since,
    resumesAt: item.kind === "paused" ? (item.resumesAt ?? null) : null,
    line: clip(liveActivityStepWords(locale, item), 140),
    look: lookOf(byId.get(item.agentId)?.appearance as AgentAppearance | null | undefined),
    approval: decisions.get(item) ?? null,
  }));

  const statusOf = new Map(statuses.flat().map((s) => [s.agentId, s]));
  const team: WatchAgent[] = [];
  for (const m of memberships) {
    const speaker = speakerOf(m);
    const mine = rows
      .filter((a) => a.orgId === m.orgId && canTalkTo(a, userId, speaker))
      .map((a): WatchAgent => {
        const s = statusOf.get(a.id);
        return {
          id: a.id,
          orgId: a.orgId,
          name: clip(a.name, 40),
          role: clip(a.role ?? "", 60),
          look: lookOf(a.appearance as AgentAppearance | null),
          presence: s?.presence ?? "offline",
          working: s?.working ?? false,
          line: watchStatusLine(locale, s?.status ?? null),
          activeAt: s?.activeAt ? new Date(s.activeAt).getTime() : null,
        };
      })
      .sort(
        (a, b) =>
          Number(b.working) - Number(a.working) ||
          (b.activeAt ?? 0) - (a.activeAt ?? 0) ||
          a.name.localeCompare(b.name),
      )
      .slice(0, WATCH_TEAM_MAX);
    team.push(...mine);
  }

  return {
    v: 1,
    at: now.getTime(),
    now: nowItems,
    team,
    orgs: memberships.map((m) => ({ id: m.orgId, name: clip(m.orgName, 40) })),
  };
}
