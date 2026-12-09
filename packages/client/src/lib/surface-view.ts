import type { HttpApi } from "../api/client";
import { ApiError } from "../api/http";
import type { DesktopStatus, IssueActivity, IssuePriority, IssueStatus } from "../api/types";

/*
 * A page opened from a link in an outside chat (the server's `/api/app/view/*`): what it shows and how it asks for
 * it. No sign-in: the link's token is traded for a secret the page keeps and sends as a bearer.
 */

export type SurfaceViewKind = "screen" | "board" | "task" | "plan";

/** A view a reply sent a link to on the outside chat, as the message keeps it (`meta.views`): what it opens there. */
export interface SurfaceViewRef {
  kind: SurfaceViewKind;
  /** The agent whose screen it is, the task, or the workspace for its board. */
  id: string;
  /** A task's number: the app opens a task by it. */
  number?: number;
}

const VIEW_KINDS: readonly string[] = ["screen", "board", "task"] satisfies SurfaceViewKind[];

/** `meta.views`: the reply's buttons to the same pages in the app, one per view, a task only with its number. */
export function viewRefsOf(meta: Record<string, unknown> | null | undefined): SurfaceViewRef[] {
  const list = Array.isArray(meta?.views) ? (meta.views as unknown[]) : [];
  return list.flatMap((v) => {
    const { kind, id, number } = (v ?? {}) as { kind?: unknown; id?: unknown; number?: unknown };
    if (typeof kind !== "string" || !VIEW_KINDS.includes(kind) || typeof id !== "string") return [];
    if (kind !== "task") return [{ kind: kind as SurfaceViewKind, id }];
    return typeof number === "number" && Number.isInteger(number) && number > 0
      ? [{ kind: "task" as const, id, number }]
      : [];
  });
}

export interface SurfaceView {
  kind: SurfaceViewKind;
  /** A screen's page whose person took control on it. */
  control: boolean;
  orgId: string;
  orgName: string;
  title: string;
  agentId: string | null;
  agentName: string | null;
  taskId: string | null;
  expiresAt: string;
  /** How long until then, from the server's answer: a phone's own clock may be wrong. */
  closesInMs: number;
  locale: string;
  surface: string;
}

export interface ViewActor {
  type: "person" | "agent";
  id: string;
  name: string;
  appearance: { color: string; eyes: string; accessory: string } | null;
}

export interface ViewBoardTask {
  id: string;
  number: number;
  title: string;
  status: IssueStatus;
  columnId: string | null;
  boardRank: number;
  priority: IssuePriority;
  assignees: ViewActor[];
  working: boolean;
  blocked: boolean;
}

export interface ViewBoardColumn {
  id: string;
  stage: IssueStatus;
  name: string | null;
}

export interface ViewBoard {
  columns: ViewBoardColumn[];
  tasks: ViewBoardTask[];
}

export interface ViewTask extends ViewBoardTask {
  description: string;
  dueDate: string | null;
  criteria: { text: string; done: boolean }[];
  work: {
    agent: ViewActor | null;
    state: "running" | "waiting_approval" | "waiting_input" | "stalled";
    since: string;
    steps: { tool: string; detail?: string; at: string; outcome?: "refused" | "waiting" }[];
    reason?: "failed" | "canceled" | "budget";
  } | null;
  activity: (Pick<IssueActivity, "id" | "kind" | "text" | "textCode" | "textParams" | "auto" | "createdAt"> & {
    author: ViewActor | null;
    assignee: ViewActor | null;
  })[];
  files: { id: string; title: string }[];
  messages: { id: string; author: ViewActor | null; body: string; createdAt: string }[];
}

/** A plan view's workspace, and whether it still waits for its plan. */
export interface ViewPlan {
  orgName: string;
  held: boolean;
  surface: string;
  /** Opens the outside chat with nothing typed. */
  backUrl: string;
}

export interface ViewScreen {
  /** The person the page is for. */
  me: string;
  status: DesktopStatus;
}

/** How a page ended, for the one screen that says so: the link ran out, was opened before, or its time was up. */
export type ViewEnd = "gone" | "opened" | "closed";

/** What an error of the page's calls means for it: an end, or null for one worth trying again. */
export function viewEnd(error: unknown, opened: boolean): ViewEnd | null {
  if (!(error instanceof ApiError)) return null;
  if (error.code === "view.opened") return "opened";
  if (error.code === "view.gone") return opened ? "closed" : "gone";
  return null;
}

/** The page's calls, each carrying its secret (`ApiClient.views`, bound to one page's session). */
export function viewApiOf(views: HttpApi["views"], session: string) {
  return {
    me: () => views.me(session),
    board: () => views.board(session),
    task: (taskId: string) => views.task(session, taskId),
    screen: () => views.screen(session),
    plan: () => views.plan(session),
    billingLink: () => views.billingLink(session),
    takeover: () => views.takeover(session),
    done: () => views.done(session),
  };
}

export type ViewApi = ReturnType<typeof viewApiOf>;

/** The subprotocols a page's socket to its screen names: the marker, then its secret (a socket sends no header). */
export const viewSocketProtocols = (session: string) => ["agentes.view", session];

/** The board's columns in order, each with its tasks as the board ranks them. */
export function viewColumns(board: ViewBoard): (ViewBoardColumn & { tasks: ViewBoardTask[] })[] {
  return board.columns.map((column) => ({
    ...column,
    tasks: board.tasks
      .filter((t) => (t.columnId ?? board.columns.find((c) => c.stage === t.status)?.id) === column.id)
      .sort((a, b) => a.boardRank - b.boardRank),
  }));
}
