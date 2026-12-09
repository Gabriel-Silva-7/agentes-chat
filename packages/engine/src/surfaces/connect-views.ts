import type { PubSub } from "@agenteschat/adapters";
import { and, asc, type Database, eq, inArray, isNull, schema } from "@agenteschat/db";
import { decideApproval } from "../approvals";
import { setAgentBrain } from "../brain-settings";
import type { MemoryJudging } from "../context/items";
import { ConflictError, ForbiddenError } from "../errors";
import { publishAgentsChanged } from "../events";
import {
  type AccountLoginStatus,
  type AccountLoginView,
  accountLoginStatus,
  beginAccountLogin,
  type MachineAccountHubDeps,
  sendAccountLoginCode,
} from "../machine-accounts";
import { mayBeHome, publishMachineAgentsChanged } from "../machines";
import { requireChangePermission } from "../organizations";
import { surfaceOn } from "./config";
import { tellSurfaceConnected } from "./deliveries";
import { endSurfaceView, type SurfaceViewSession, updateViewSession, viewGone } from "./views";

/**
 * What the `connect_ai`, `connect` and `approval` pages of the outside chat (ADR 0187 §12) do, each as the linked person
 * by the app's own rules: a plan signed in on the workspace's computer, an approval decided. A key, an app's sign-in
 * and a database are written by the server's routes, which hold what the app's own routes use for them, and end with
 * `finishConnectView`. Apart from `views.ts`, which loads none of the computers' code.
 */

const notAllowed = () => new ForbiddenError("This page takes no such answer", "view.not_allowed");

/** The plans a `connect_ai` page signs in: Claude's and ChatGPT's, through their CLIs on the computer. */
export const VIEW_SIGN_IN_KINDS = ["claude_code", "codex"] as const;
export type ViewSignInKind = (typeof VIEW_SIGN_IN_KINDS)[number];

/**
 * Ends the page's session and says in the chat what it connected. `view.gone` when it had ended already: a page
 * connects once.
 */
export async function finishConnectView(
  deps: { db: Database; pubsub?: PubSub },
  secret: string,
  session: SurfaceViewSession,
  name: string,
): Promise<void> {
  if (!(await endSurfaceView(deps.db, secret))) throw viewGone();
  await tellSurfaceConnected(deps, session.orgId, { id: session.linkId, userId: session.userId }, name);
}

/**
 * The computer a plan signs in on: the first offered agent's, else the first of the workspace's computers the person
 * may use (a connected one only if they paired it). Null when there is none.
 */
async function signInMachine(db: Database, session: SurfaceViewSession): Promise<string | null> {
  const agentIds = session.ai?.agentIds ?? [];
  if (agentIds.length > 0) {
    const rows = await db
      .select({ id: schema.agents.id, machineId: schema.agents.machineId })
      .from(schema.agents)
      .where(and(eq(schema.agents.orgId, session.orgId), inArray(schema.agents.id, agentIds)));
    const first = agentIds.map((id) => rows.find((r) => r.id === id)?.machineId).find(Boolean);
    if (first) return first;
  }
  const machines = await db
    .select({ id: schema.machines.id, kind: schema.machines.kind, pairedBy: schema.machines.pairedByUserId })
    .from(schema.machines)
    .where(and(eq(schema.machines.orgId, session.orgId), isNull(schema.machines.deletedAt)))
    .orderBy(asc(schema.machines.createdAt));
  return machines.find((m) => mayBeHome(m) && (m.kind !== "connected" || m.pairedBy === session.userId))?.id ?? null;
}

/**
 * Begins a plan's sign-in on the computer, as `POST …/account-logins` would for the person: the account is theirs.
 * The page keeps reading and answering that sign-in alone.
 */
export async function beginViewSignIn(
  deps: MachineAccountHubDeps,
  secret: string,
  session: SurfaceViewSession,
  kind: ViewSignInKind,
): Promise<AccountLoginView> {
  if (session.kind !== "connect_ai") throw notAllowed();
  const machineId = await signInMachine(deps.db, session);
  if (!machineId) throw new ConflictError("No computer here can sign in to a plan yet", "view.no_computer");
  const login = await beginAccountLogin(deps, session.userId, session.orgId, machineId, kind);
  await updateViewSession(deps.db, secret, { ...session, signIn: { machineId, loginId: login.loginId } });
  return login;
}

const signInOf = (session: SurfaceViewSession) => {
  if (session.kind !== "connect_ai" || !session.signIn) throw notAllowed();
  return session.signIn;
};

/** Claude's code, sealed in the browser to the computer's key, for the page's sign-in. */
export async function viewSignInCode(deps: MachineAccountHubDeps, session: SurfaceViewSession, box: unknown) {
  const { machineId, loginId } = signInOf(session);
  await sendAccountLoginCode(deps, session.userId, session.orgId, machineId, loginId, box);
}

export interface ViewSignInStatus extends AccountLoginStatus {
  /** Once `done`: the offered agents that think with it now, and those it couldn't be given to, by id. */
  moved?: string[];
  notMoved?: string[];
}

/**
 * Where the page's sign-in is. Once done, the offered agents think with the new account (each as `PUT …/brain` would,
 * the person's own rights), the page closes and the chat says so.
 */
export async function viewSignInStatus(
  deps: MachineAccountHubDeps,
  secret: string,
  session: SurfaceViewSession,
): Promise<ViewSignInStatus> {
  const { machineId, loginId } = signInOf(session);
  const status = await accountLoginStatus(deps, session.userId, session.orgId, machineId, loginId);
  const account = status.state === "done" ? status.account : undefined;
  if (!account) return status;
  const moved: string[] = [];
  const notMoved: string[] = [];
  for (const agentId of session.ai?.agentIds ?? []) {
    const input = { scope: "mine", brain: account.kind, account: account.id };
    await setAgentBrain(deps, session.userId, session.orgId, agentId, input).then(
      () => moved.push(agentId),
      () => notMoved.push(agentId),
    );
  }
  if (moved.length > 0) {
    await publishMachineAgentsChanged(deps.pubsub, session.orgId);
    await publishAgentsChanged(deps.pubsub, session.orgId);
  }
  await finishConnectView(deps, secret, session, account.label);
  return { ...status, moved, notMoved };
}

/**
 * Decides the page's approval as the linked person, by `decideApproval`'s rules as in the app (the surface adds and
 * lifts none), recorded as decided on the surface. The page closes with it.
 */
export async function decideViewApproval(
  deps: { db: Database; pubsub: PubSub; memory?: MemoryJudging },
  secret: string,
  session: SurfaceViewSession,
  input: { decision: "approve" | "refuse"; reason?: string },
): Promise<{ status: string }> {
  if (session.kind !== "approval") throw notAllowed();
  const { userId, orgId, targetId } = session;
  // The app's routes refuse every change in a workspace being deleted before `decideApproval` runs.
  await requireChangePermission(deps.db, userId, orgId, "read");
  const decided = await decideApproval(deps, userId, orgId, targetId, {
    decision: input.decision,
    ...(input.reason ? { reason: input.reason } : {}),
    ...(surfaceOn() ? { surface: surfaceOn()?.id } : {}),
  });
  await endSurfaceView(deps.db, secret);
  return { status: decided.status };
}
