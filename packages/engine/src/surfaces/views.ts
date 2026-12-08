import { and, asc, type Database, type Executor, eq, gt, schema, sql } from "@agenteschat/db";
import { serverText } from "@agenteschat/i18n";
import type { AppLocale } from "@agenteschat/i18n/locale";
import { agentsByHandle } from "../agents";
import { randomToken, sha256 } from "../crypto";
import { requireDesktopAccess } from "../desktop";
import { ConflictError, ForbiddenError, NotFoundError } from "../errors";
import { getIssue } from "../issues";
import { publicPageLink } from "../message-links";
import { getMembership, requireActiveMembership } from "../organizations";
import { personLocale } from "../requester";
import { isRightHand } from "../right-hand";
import type { ToolContext, ToolDefinition, ToolOutput, ToolSource } from "../tools/types";
import { SEND_VIEW_LINK_TOOL, surfaceAllowed, surfaceOn } from "./config";
import { startedByAnother, surfaceConversation, surfaceOfRun } from "./deliveries";

/**
 * Pages of ours that open from a link in the outside chat, each built for one view (ADR 0187 §12): an agent's live
 * screen, the board of tasks, one task. The right hand asks for one with `send_view_link` on a turn that came from the
 * surface; the link is minted when the reply's delivery is listed, for the linked person alone, and its token is the
 * proof: no sign-in. The page trades the token once for a session it keeps in its tab, and every request of that
 * session checks again the link, the membership and what the person may see.
 *
 * ponytail: the link, its opened mark and the session are rows of `verifications`, like link codes. A table of their
 * own when views need listing, or closing from somewhere else.
 */

const { verifications, surfaceLinks, surfaceDeliveries, users, agents, agentRunSteps } = schema;

export const SURFACE_VIEW_KINDS = ["screen", "board", "task"] as const;
export type SurfaceViewKind = (typeof SURFACE_VIEW_KINDS)[number];

/** How long a link waits for its first open. A chat keeps a sent button forever: the short wait makes an old one safe. */
export const VIEW_FIRST_OPEN_MS = 10 * 60_000;
/** How long the page stays usable once opened. */
export const VIEW_OPEN_MS: Record<SurfaceViewKind, number> = {
  board: 60 * 60_000,
  task: 60 * 60_000,
  screen: 30 * 60_000,
};
/** Taking control on a screen's page closes it this long after, at the latest. */
export const VIEW_CONTROL_MS = 15 * 60_000;
/** Links one reply carries at most. */
export const VIEWS_PER_REPLY = 3;

const linkId = (token: string) => `surface-view:${sha256(token)}`;
const openedId = (token: string) => `surface-view-opened:${sha256(token)}`;
const sessionId = (secret: string) => `surface-view-session:${sha256(secret)}`;

/** What a link opens, for whom: kept on the tool's step, on the link and on the session. */
interface ViewGrant {
  kind: SurfaceViewKind;
  /** The agent whose screen it is, the task, or the workspace for its board. */
  targetId: string;
  userId: string;
  linkId: string;
  orgId: string;
  /** A screen's session after "Take control". */
  control?: true;
}

export interface SurfaceViewSession extends ViewGrant {
  expiresAt: Date;
  /** What the page's bar names: the agent, or the task. */
  subject: ViewSubject;
}

type ViewSubject =
  | { kind: "screen"; agentId: string; name: string }
  | { kind: "board" }
  | { kind: "task"; number: number; title: string };

const gone = () => new NotFoundError("This link ran out. Ask for a new one in the chat.", "view.gone");

const grantOf = (stored: unknown): ViewGrant | null => {
  const v = (stored ?? {}) as Partial<ViewGrant>;
  const known = SURFACE_VIEW_KINDS.includes(v.kind as SurfaceViewKind);
  return known && v.targetId && v.userId && v.linkId && v.orgId ? (v as ViewGrant) : null;
};

/** A row's value as the grant it holds. */
const storedGrant = (value: string | undefined): ViewGrant | null => {
  try {
    return value ? grantOf(JSON.parse(value)) : null;
  } catch {
    return null;
  }
};

/**
 * What the person may see of a view's object now, by the app's own rule for it: the agent's screen
 * (`requireDesktopAccess`), the task (`getIssue`), the board (a member). Throws what the app's route would.
 */
async function subjectOf(
  db: Database,
  grant: Pick<ViewGrant, "kind" | "targetId" | "userId" | "orgId">,
): Promise<ViewSubject> {
  if (grant.kind === "board") return { kind: "board" };
  if (grant.kind === "task") {
    const task = await getIssue(db, { type: "person", userId: grant.userId }, grant.orgId, { id: grant.targetId });
    return { kind: "task", number: task.number, title: task.title };
  }
  await requireDesktopAccess(db, grant.userId, grant.orgId, grant.targetId);
  const [agent] = await db
    .select({ name: agents.name })
    .from(agents)
    .where(and(eq(agents.orgId, grant.orgId), eq(agents.id, grant.targetId)));
  if (!agent) throw new NotFoundError();
  return { kind: "screen", agentId: grant.targetId, name: agent.name };
}

/**
 * Whether the grant still stands: the surface is on, the link it was made for is the person's and active, their
 * account may use the surface, they are a member in good standing, and they may see what it shows. The subject, or
 * null.
 */
async function standing(db: Database, grant: ViewGrant): Promise<ViewSubject | null> {
  const surface = surfaceOn();
  if (!surface) return null;
  const [link] = await db
    .select({ email: users.email })
    .from(surfaceLinks)
    .innerJoin(users, eq(users.id, surfaceLinks.userId))
    .where(
      and(
        eq(surfaceLinks.id, grant.linkId),
        eq(surfaceLinks.userId, grant.userId),
        eq(surfaceLinks.surface, surface.id),
        eq(surfaceLinks.status, "active"),
      ),
    );
  if (!link || !surfaceAllowed(link.email)) return null;
  try {
    await requireActiveMembership(db, grant.userId, grant.orgId);
    return await subjectOf(db, grant);
  } catch (error) {
    if (error instanceof NotFoundError || error instanceof ForbiddenError) return null;
    throw error;
  }
}

/** The view's name in the person's language, as its link's button and the page's bar say it. */
export function viewTitle(locale: AppLocale, subject: ViewSubject): string {
  if (subject.kind === "screen") return serverText(locale, "surface.view.title.screen", { name: subject.name });
  if (subject.kind === "task") return `#${subject.number} ${subject.title}`;
  return serverText(locale, "surface.view.title.board");
}

// ── Asked for by the right hand ───────────────────────────────────────────────

/**
 * The linked person a run of the right hand may send a view link to: the one whose surface message it answers, or,
 * for what it posts later by itself, the one whose conversation here is on the surface now, unless another member
 * started the run. Null for any other run.
 */
async function viewReader(ctx: ToolContext): Promise<{ userId: string; linkId: string } | null> {
  const turn = await surfaceOfRun(ctx.db, ctx.orgId, ctx.runId);
  if (turn) return turn;
  // Every message posted so far counts: the newest id there can be stands for "now".
  const now = { id: "ffffffff-ffff-ffff-ffff-ffffffffffff", channelId: ctx.channelId, createdAt: new Date() };
  const place = await surfaceConversation(ctx.db, ctx.orgId, now);
  // As `queueSurfaceDelivery` keeps it: what a run another member started posts here stays in the app.
  if (!place || (await startedByAnother(ctx.db, ctx.orgId, ctx.runId, place.userId))) return null;
  return place;
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

async function requestView(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  const surface = surfaceOn();
  const refused = (content: string): ToolOutput => ({ content, isError: true });
  const reader = surface ? await viewReader(ctx) : null;
  if (!surface || !reader) {
    return refused(
      "Nobody reads this conversation on an outside chat right now, so no link is sent. In the app the person opens the screen, the board or the task themselves: say where it is.",
    );
  }
  const kind = input.view as SurfaceViewKind;
  if (!SURFACE_VIEW_KINDS.includes(kind)) return refused(`Pick a view: ${SURFACE_VIEW_KINDS.join(", ")}.`);
  let targetId = ctx.orgId;
  if (kind === "screen") {
    const named = await agentsByHandle(ctx.db, ctx.orgId, [input.agent]);
    const agent = named.rows[0];
    if (!agent) return refused("Say whose screen in `agent`: the @handle of an agent of this workspace.");
    targetId = agent.id;
  }
  if (kind === "task") {
    const number = Number(input.task);
    if (!Number.isInteger(number) || number < 1) return refused("Say which task in `task`: its number.");
    const person = { type: "person" as const, userId: reader.userId };
    const task = await getIssue(ctx.db, person, ctx.orgId, { number }).catch(() => null);
    if (!task) return refused(`They see no task #${number}.`);
    targetId = task.id;
  }
  const grant: ViewGrant = { kind, targetId, orgId: ctx.orgId, ...reader };
  const subject = await standing(ctx.db, grant);
  if (!subject) {
    return refused(
      kind === "screen"
        ? "They may not watch this agent's whole screen, or it has none to show (a browser alone shows in the agentes.chat app). Say so in one line."
        : "They can't open this from there right now. Say so in one line.",
    );
  }
  const minutes = VIEW_OPEN_MS[kind] / 60_000;
  return {
    content: `A link to ${viewTitle("en", subject)} goes with your reply on ${surface.name}, as a button that opens the page for them alone. It works once, for ${VIEW_FIRST_OPEN_MS / 60_000} minutes, and the page then stays open ${minutes} minutes. Say in one line what it opens. Never write a link yourself.`,
    data: { surfaceView: grant },
  };
}

/** A view a reply sent a link to, as the app keeps it on the message (`meta.views`): what it opens, never a link. */
export interface SurfaceViewRef {
  kind: SurfaceViewKind;
  /** The agent whose screen it is, the task, or the workspace for its board. */
  id: string;
  /** The task's number: the app opens a task by it. */
  number?: number;
}

const IN_APP_NOTE =
  "The same reply in the agentes.chat app carries a button that opens this page there too. Write your line so it reads right in both places: say what it opens, without saying which app the button is in or how long the link lasts.";

/**
 * `requestView`, and the same view for the app (`appView`, the reply's `meta.views`): there its button opens the page
 * in the app, under the app's own rules for who may see it.
 */
async function requestViewBoth(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  const out = await requestView(input, ctx);
  const grant = out.isError ? null : grantOf(out.data?.surfaceView);
  if (!grant) return out;
  const appView: SurfaceViewRef = {
    kind: grant.kind,
    id: grant.targetId,
    ...(grant.kind === "task" ? { number: Number(input.task) } : {}),
  };
  return { ...out, content: `${out.content} ${IN_APP_NOTE}`, data: { ...out.data, appView } };
}

/**
 * `send_view_link`, the right hand's alone and only where a surface is on: it asks for a link to one page of ours to
 * go out with its reply. Nothing is minted here and the model never reads a link, so none can end up in its words.
 */
export function createSurfaceViewToolSource(): ToolSource {
  const tool: ToolDefinition = {
    name: SEND_VIEW_LINK_TOOL,
    description:
      "Send the person a link that opens one page of ours inside the outside chat they are reading you on, with no sign-in: an agent's live screen (where they may also take control of it), the board of the workspace's tasks, or one task. Use it when they ask to see, watch or open any of these, or to take control of an agent's computer. The link goes with your next reply as a button, works once and only for them, and closes by itself. Only for a conversation they read on the outside chat: in the app it sends nothing.",
    scope: "",
    inputSchema: {
      type: "object",
      properties: {
        view: {
          type: "string",
          enum: [...SURFACE_VIEW_KINDS],
          description:
            "screen: an agent's live screen, with Take control on it. board: the workspace's tasks. task: one task.",
        },
        agent: { type: "string", minLength: 1, maxLength: 64, description: "With `screen`: the agent's @handle." },
        task: { type: "integer", minimum: 1, description: "With `task`: the task's number." },
      },
      required: ["view"],
      additionalProperties: false,
    },
    describe: (input) => ({ title: `Send a link to a page (${str(input.view)})` }),
    execute: requestViewBoth,
  };
  return {
    name: "surface-views",
    async tools(ctx) {
      if (!ctx.runId || !surfaceOn()) return [];
      const [agent] = await ctx.db
        .select({ builtin: agents.builtin })
        .from(agents)
        .where(and(eq(agents.orgId, ctx.orgId), eq(agents.id, ctx.agentId)));
      return isRightHand(agent) ? [tool] : [];
    },
  };
}

// ── Minted as the delivery is listed ──────────────────────────────────────────

/**
 * The views the run asked for before it posted this message and after its last one that went out on the surface,
 * oldest first. A line the surface never got (work in progress, a quiet notice) takes no link with it.
 */
async function askedBefore(
  db: Executor,
  orgId: string,
  message: { id: string; agentRunId: string | null },
): Promise<ViewGrant[]> {
  if (!message.agentRunId) return [];
  const posted = sql`(select s.seq from ${agentRunSteps} s where s.run_id = ${message.agentRunId} and s.kind = 'message' and s.data->>'messageId' = ${message.id} limit 1)`;
  const rows = await db
    .select({ data: agentRunSteps.data })
    .from(agentRunSteps)
    .where(
      and(
        eq(agentRunSteps.orgId, orgId),
        eq(agentRunSteps.runId, message.agentRunId),
        eq(agentRunSteps.kind, "tool_result"),
        sql`${agentRunSteps.data}->>'name' = ${SEND_VIEW_LINK_TOOL}`,
        sql`${agentRunSteps.data}->'data' ? 'surfaceView'`,
        sql`${agentRunSteps.seq} < ${posted}`,
        sql`${agentRunSteps.seq} > coalesce((select max(p.seq) from ${agentRunSteps} p where p.run_id = ${message.agentRunId} and p.kind = 'message' and p.seq < ${posted} and exists (select 1 from ${surfaceDeliveries} d where d.kind = 'reply' and d.message_id = (p.data->>'messageId')::uuid)), -1)`,
      ),
    )
    .orderBy(asc(agentRunSteps.seq));
  return rows.flatMap((r) => {
    const grant = grantOf((r.data.data as { surfaceView?: unknown } | undefined)?.surfaceView);
    return grant ? [grant] : [];
  });
}

export interface SurfaceViewLink {
  kind: SurfaceViewKind;
  title: string;
  url: string;
}

/**
 * The links a reply's delivery carries, minted now: one per view its run asked for, for the link the delivery goes
 * out on and that person alone, while they may still see it. Each listing mints new ones, so a link starts its
 * `VIEW_FIRST_OPEN_MS` as the service gets it. The token is shown here once and kept only hashed.
 */
export async function viewLinksOf(
  db: Database,
  orgId: string,
  message: { id: string; agentRunId: string | null },
  link: { id: string; userId: string },
  locale: AppLocale,
): Promise<SurfaceViewLink[]> {
  const asked = (await askedBefore(db, orgId, message)).filter(
    (g) => g.linkId === link.id && g.userId === link.userId && g.orgId === orgId,
  );
  const unique = asked.filter((g, i) => asked.findIndex((o) => o.kind === g.kind && o.targetId === g.targetId) === i);
  const out: SurfaceViewLink[] = [];
  for (const { control: _, ...grant } of unique.slice(0, VIEWS_PER_REPLY)) {
    const subject = await standing(db, grant);
    if (!subject) continue;
    const token = randomToken(32);
    await db.insert(verifications).values({
      id: Bun.randomUUIDv7(),
      identifier: linkId(token),
      value: JSON.stringify(grant),
      expiresAt: new Date(Date.now() + VIEW_FIRST_OPEN_MS),
    });
    // After the `#`: a browser sends no fragment to a server, so the token stays out of every request and log.
    out.push({ kind: grant.kind, title: viewTitle(locale, subject), url: publicPageLink(`/v#t=${token}`) });
  }
  return out;
}

// ── Opened by the page ────────────────────────────────────────────────────────

export interface SurfaceViewInfo {
  kind: SurfaceViewKind;
  /** A screen's page whose person took control on it. */
  control: boolean;
  orgId: string;
  orgName: string;
  title: string;
  /** The agent whose screen it shows, and its name for the page's words. */
  agentId: string | null;
  agentName: string | null;
  /** The task it shows. */
  taskId: string | null;
  /** When the page closes. */
  expiresAt: string;
  /** The same, as milliseconds from this answer: a phone's own clock may be wrong. */
  closesInMs: number;
  /** The person's language: the page is written in it. */
  locale: AppLocale;
  /** The outside chat's name, for "ask for a new one in …". */
  surface: string;
}

async function infoOf(db: Database, session: SurfaceViewSession): Promise<SurfaceViewInfo> {
  const [membership, locale] = await Promise.all([
    getMembership(db, session.userId, session.orgId),
    personLocale(db, session.userId),
  ]);
  return {
    kind: session.kind,
    control: session.control === true,
    orgId: session.orgId,
    orgName: membership?.orgName ?? "",
    title: viewTitle(locale, session.subject),
    agentId: session.kind === "screen" ? session.targetId : null,
    agentName: session.subject.kind === "screen" ? session.subject.name : null,
    taskId: session.kind === "task" ? session.targetId : null,
    expiresAt: session.expiresAt.toISOString(),
    closesInMs: Math.max(0, session.expiresAt.getTime() - Date.now()),
    locale,
    surface: surfaceOn()?.name ?? "",
  };
}

/**
 * The page trades its link's token for a session, once: the secret it then sends with every request, kept only
 * hashed. `view.opened` for a link already traded (while its page could still be open), `view.gone` for one that ran
 * out, never existed, or whose person lost what it shows.
 */
export async function openSurfaceView(
  db: Database,
  token: string,
): Promise<{ session: string; view: SurfaceViewInfo }> {
  const at = new Date();
  const secret = randomToken(32);
  const opened = await db.transaction(async (tx) => {
    const [row] = await tx
      .delete(verifications)
      .where(and(eq(verifications.identifier, linkId(token)), gt(verifications.expiresAt, at)))
      .returning({ value: verifications.value });
    const grant = storedGrant(row?.value);
    if (!grant) return null;
    const expiresAt = new Date(at.getTime() + VIEW_OPEN_MS[grant.kind]);
    await tx.insert(verifications).values([
      { id: Bun.randomUUIDv7(), identifier: openedId(token), value: "1", expiresAt },
      { id: Bun.randomUUIDv7(), identifier: sessionId(secret), value: JSON.stringify(grant), expiresAt },
    ]);
    return { grant, expiresAt };
  });
  if (!opened) {
    const [before] = await db
      .select({ id: verifications.id })
      .from(verifications)
      .where(and(eq(verifications.identifier, openedId(token)), gt(verifications.expiresAt, at)));
    if (before) {
      throw new ConflictError("This link was already opened. Ask for a new one in the chat.", "view.opened");
    }
    throw gone();
  }
  const subject = await standing(db, opened.grant);
  if (!subject) {
    await db.delete(verifications).where(eq(verifications.identifier, sessionId(secret)));
    throw gone();
  }
  return { session: secret, view: await infoOf(db, { ...opened.grant, expiresAt: opened.expiresAt, subject }) };
}

/**
 * The session behind a page's secret, checked whole on every use (`standing`): `view.gone` once its time is up, its
 * link or membership ended, or the person may no longer see what it shows.
 */
export async function surfaceViewSession(db: Database, secret: string): Promise<SurfaceViewSession> {
  const [row] = await db
    .select({ value: verifications.value, expiresAt: verifications.expiresAt })
    .from(verifications)
    .where(and(eq(verifications.identifier, sessionId(secret)), gt(verifications.expiresAt, new Date())));
  const grant = storedGrant(row?.value);
  const subject = grant ? await standing(db, grant) : null;
  if (!row || !grant || !subject) throw gone();
  return { ...grant, expiresAt: row.expiresAt, subject };
}

/** What the page shows around its view. */
export const surfaceViewInfo = async (db: Database, secret: string) => infoOf(db, await surfaceViewSession(db, secret));

/**
 * The person took control on a screen's page: the session is a control one from now, and closes `VIEW_CONTROL_MS`
 * from now at the latest, never later than it would have.
 */
export async function markViewControl(db: Database, secret: string): Promise<SurfaceViewInfo> {
  const session = await surfaceViewSession(db, secret);
  if (session.kind !== "screen") throw new ForbiddenError("This page shows no screen", "view.not_allowed");
  const { expiresAt: was, subject, ...grant } = session;
  const expiresAt = new Date(Math.min(was.getTime(), Date.now() + VIEW_CONTROL_MS));
  await db
    .update(verifications)
    .set({ value: JSON.stringify({ ...grant, control: true }), expiresAt })
    .where(eq(verifications.identifier, sessionId(secret)));
  return infoOf(db, { ...grant, control: true, expiresAt, subject });
}
