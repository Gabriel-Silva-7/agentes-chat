import type { DesktopStatus } from "@agenteschat/client";
import type { SurfaceView, ViewActor, ViewBoard, ViewScreen, ViewTask } from "@agenteschat/client/lib/surface-view";
import { ADA_ID, type FakeState, NOW, ORG_ID } from "./fake-api";

/** What the pages opened from an outside chat show, for the tests and the stories: Acme's board, a task, Ada's screen. */

export const VIEW_TOKEN = "view-token-000000000000000000";

const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000).toISOString();

export const viewOf = (kind: SurfaceView["kind"], over: Partial<SurfaceView> = {}): SurfaceView => ({
  kind,
  control: false,
  orgId: ORG_ID,
  orgName: "Acme",
  title:
    kind === "screen"
      ? "Ada's screen"
      : kind === "task"
        ? "#131 Fix the sign-in on Safari"
        : kind === "plan"
          ? "Plan for Acme"
          : "Tasks",
  agentId: kind === "screen" ? ADA_ID : null,
  agentName: kind === "screen" ? "Ada" : null,
  taskId: kind === "task" ? "00000000-0000-4000-8000-000000000131" : null,
  expiresAt: at(kind === "screen" || kind === "plan" ? 30 : 60),
  closesInMs: (kind === "screen" || kind === "plan" ? 30 : 60) * 60_000,
  locale: "en",
  surface: "Example Chat",
  ...over,
});

export const ADA: ViewActor = {
  type: "agent",
  id: ADA_ID,
  name: "Ada",
  appearance: { color: "violet", eyes: "happy", accessory: "none" },
};
export const WALTER: ViewActor = { type: "person", id: "u-walter", name: "Walter", appearance: null };
export const JOAO: ViewActor = { type: "person", id: "u-joao", name: "João", appearance: null };

const COLUMNS: ViewBoard["columns"] = [
  { id: "00000000-0000-4000-8000-0000000000c1", stage: "todo", name: null },
  { id: "00000000-0000-4000-8000-0000000000c2", stage: "in_progress", name: null },
  { id: "00000000-0000-4000-8000-0000000000c3", stage: "in_review", name: "Waiting on the client" },
  { id: "00000000-0000-4000-8000-0000000000c4", stage: "done", name: null },
];

const card = (
  number: number,
  title: string,
  column: number,
  over: Partial<ViewTask> = {},
): ViewBoard["tasks"][number] => ({
  id: `00000000-0000-4000-8000-000000000${number}`,
  number,
  title,
  status: COLUMNS[column]?.stage ?? "todo",
  columnId: COLUMNS[column]?.id ?? null,
  boardRank: number,
  priority: "normal",
  assignees: [],
  working: false,
  blocked: false,
  ...over,
});

export const BOARD: ViewBoard = {
  columns: COLUMNS,
  tasks: [
    card(131, "Fix the sign-in on Safari", 1, { assignees: [ADA, WALTER], working: true, priority: "high" }),
    card(128, "Write the March report", 0, { assignees: [JOAO] }),
    card(133, "Renew the `acme.example.com` certificate before it runs out on the 30th", 0),
    card(127, "Price list for the new plans", 2, { assignees: [WALTER, JOAO, ADA] }),
    card(120, "Welcome email", 3, { assignees: [ADA] }),
  ],
};

export const TASK: ViewTask = {
  ...(BOARD.tasks[0] as ViewBoard["tasks"][number]),
  description: "People on Safari 17 tap Sign in and nothing happens.\nIt works on Chrome and Firefox.",
  dueDate: null,
  criteria: [
    { text: "Sign-in works on Safari 17", done: true },
    { text: "An automated test covers it", done: false },
  ],
  work: {
    agent: ADA,
    state: "running",
    since: at(-12),
    steps: [
      { tool: "browser_open", at: at(-9) },
      { tool: "run_code", at: at(-4) },
    ],
  },
  activity: [
    {
      id: "a1",
      kind: "event",
      text: "created the task",
      textCode: "created",
      createdAt: at(-300),
      author: WALTER,
      assignee: null,
    },
    {
      id: "a2",
      kind: "event",
      text: "assigned Ada",
      textCode: "assigned",
      createdAt: at(-290),
      author: WALTER,
      assignee: ADA,
    },
    {
      id: "a3",
      kind: "comment",
      text: "The cookie is dropped by Safari's tracking prevention. I'm moving the session to a first-party cookie.",
      createdAt: at(-30),
      author: ADA,
      assignee: null,
    },
  ],
  files: [
    { id: "00000000-0000-4000-8000-0000000000f1", title: "safari-console.png" },
    { id: "00000000-0000-4000-8000-0000000000f2", title: "Sign-in flow.pdf" },
  ],
  messages: [
    {
      id: "00000000-0000-4000-8000-0000000000m1",
      author: WALTER,
      body: "Does this need a release, or does it go out with the next deploy?",
      createdAt: at(-20),
    },
    {
      id: "00000000-0000-4000-8000-0000000000m2",
      author: ADA,
      body: "It goes out with the next deploy.",
      createdAt: at(-18),
    },
  ],
};

const STATUS: DesktopStatus = {
  available: true,
  reason: null,
  detail: null,
  running: true,
  startedAt: at(-60),
  controllerUserId: null,
  handoff: null,
  viewers: 1,
  canControl: true,
  controlRefusal: null,
  held: false,
  browserOnDesktop: false,
};

export const screenOf = (over: Partial<DesktopStatus> = {}): ViewScreen => ({
  me: "u-walter",
  status: { ...STATUS, ...over },
});

/** The fake server's page for a link: the view, and what it reads. */
export const viewState = (
  kind: SurfaceView["kind"],
  over: Partial<NonNullable<FakeState["view"]>> = {},
): NonNullable<FakeState["view"]> => ({
  token: VIEW_TOKEN,
  view: viewOf(kind),
  board: BOARD,
  tasks: [TASK],
  ...(kind === "screen" ? { screen: screenOf() } : {}),
  ...(kind === "plan"
    ? { plan: { orgName: "Acme", held: true, surface: "Example Chat", backUrl: "https://chat.example.com/open?text=" } }
    : {}),
  ...over,
});
