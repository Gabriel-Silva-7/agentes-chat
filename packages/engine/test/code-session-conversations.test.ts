import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { userTopic } from "@agenteschat/adapters";
import { and, eq, schema, sql } from "@agenteschat/db";
import {
  CODE_SESSION_CONVERSATIONS_MAX,
  claimCodeSessionWrite,
  codeSessionBrief,
  codeSessionConversations,
  codeSessionOf,
  createCodeConversation,
  GITHUB_EVENT_JOB,
  getCodeSession,
  getMessage,
  insertMessage,
  queueGitHubAppEvent,
  recordCodeSessionPush,
} from "../src";
import {
  agentOn,
  BASE_SHA,
  BRANCH,
  codeSession,
  conversationRoot,
  pairedComputer,
  queuedTask,
  sessionNow,
  sessionRun,
} from "./code-session-helpers";
import { addMember, everyoneWithout, type Fixture, setup } from "./fixtures";

/**
 * More conversations in one code session (ADR 0215 §16): each a thread of its own over the same worktree and branch,
 * numbered from 2, read apart with what each does now; and a failing check told in the one whose turn last pushed.
 */

setDefaultTimeout(30_000);

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

async function session(worktreeState: "ready" | "preparing" = "ready") {
  f = await setup();
  const mac = await pairedComputer(f);
  await agentOn(f, mac);
  const row = await codeSession(f, { machineId: mac, worktreeState });
  return { mac, row };
}

const deps = () => ({ db: f.db, pubsub: f.pubsub });

describe("+ Conversation", () => {
  test("numbered from 2, its root written directly, never published, and the session's people told", async () => {
    const { row } = await session();
    const heard: unknown[] = [];
    f.pubsub.subscribe(userTopic(f.org.id, f.owner.id), (e) => heard.push(e));
    const published = f.listen(row.channelId);
    const second = await createCodeConversation(deps(), f.owner.id, f.org.id, row.id);
    const third = await createCodeConversation(deps(), f.owner.id, f.org.id, row.id);
    expect([second.n, third.n]).toEqual([2, 3]);
    expect((await sessionNow(f, row.id)).conversations).toBe(3);
    const root = await getMessage(f.db, f.org.id, second.rootId);
    expect(root).toMatchObject({
      channelId: row.channelId,
      threadId: null,
      authorUserId: f.owner.id,
      body: "Code session: Fix the login · conversation 2",
    });
    expect(codeSessionOf(root?.meta)).toEqual({
      sessionId: row.id,
      repo: "acme/app",
      title: "Fix the login",
      conversation: 2,
    });
    expect(published.filter((e) => e.type === "message.created")).toEqual([]);
    expect(heard).toEqual([
      { type: "code_session.updated", sessionId: row.id },
      { type: "code_session.updated", sessionId: row.id },
    ]);
  });

  test(`at most ${CODE_SESSION_CONVERSATIONS_MAX}: one more is refused, with the cap`, async () => {
    const { row } = await session();
    await f.db
      .update(schema.codeSessions)
      .set({ conversations: CODE_SESSION_CONVERSATIONS_MAX - 1 })
      .where(eq(schema.codeSessions.id, row.id));
    expect((await createCodeConversation(deps(), f.owner.id, f.org.id, row.id)).n).toBe(CODE_SESSION_CONVERSATIONS_MAX);
    const refused = createCodeConversation(deps(), f.owner.id, f.org.id, row.id);
    await expect(refused).rejects.toMatchObject({
      name: "ConflictError",
      code: "code_session.too_many_conversations",
      params: { max: CODE_SESSION_CONVERSATIONS_MAX },
    });
    expect((await sessionNow(f, row.id)).conversations).toBe(CODE_SESSION_CONVERSATIONS_MAX);
  });

  test("only once the worktree is ready, by someone who may post there, in an open session", async () => {
    const { row } = await session("preparing");
    await expect(createCodeConversation(deps(), f.owner.id, f.org.id, row.id)).rejects.toMatchObject({
      code: "code_session.not_ready",
    });
    await f.db.update(schema.codeSessions).set({ worktreeState: "ready" }).where(eq(schema.codeSessions.id, row.id));
    const outsider = await addMember(f.db, f.org.id, "member", "Bia");
    await expect(createCodeConversation(deps(), outsider.id, f.org.id, row.id)).rejects.toThrow();
    const reader = await addMember(f.db, f.org.id, "member", "Rafa");
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: row.channelId, userId: reader.id });
    await everyoneWithout(f.db, f.org.id, "post");
    await expect(createCodeConversation(deps(), reader.id, f.org.id, row.id)).rejects.toThrow();
    await f.db.update(schema.codeSessions).set({ archivedAt: new Date() }).where(eq(schema.codeSessions.id, row.id));
    await expect(createCodeConversation(deps(), f.owner.id, f.org.id, row.id)).rejects.toMatchObject({
      name: "NotFoundError",
    });
    expect((await sessionNow(f, row.id)).conversations).toBe(1);
  });
});

describe("the session's conversations", () => {
  test("the main one first, each with what it does now for the reader; only roots of the session since it opened", async () => {
    const { row } = await session();
    const second = await conversationRoot(f, row, 2);
    const third = await conversationRoot(f, row, 3);
    // Not conversations: a reply in a thread, a message without the session's mark, and a root older than the session.
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: row.channelId,
      threadId: second,
      author: { type: "person", userId: f.owner.id },
      body: "a reply",
      meta: { codeSession: { sessionId: row.id, repo: row.repo, title: row.title, conversation: 9 } },
    });
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: row.channelId,
      author: { type: "person", userId: f.owner.id },
      body: "loose",
    });
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: row.channelId,
      author: { type: "person", userId: f.owner.id },
      body: "before",
      meta: { codeSession: { sessionId: row.id, repo: row.repo, title: row.title, conversation: 7 } },
      createdAt: new Date(row.createdAt.getTime() - 60_000),
    });
    const list = () => codeSessionConversations(f.db, row, f.owner.id);
    expect((await list()).map((c) => [c.rootId, c.n, c.work])).toEqual([
      [row.rootMessageId, 1, "idle"],
      [second, 2, "idle"],
      [third, 3, "idle"],
    ]);
    expect((await list())[1]).toMatchObject({ createdBy: f.owner.id });

    // A live run in the second; something waiting on the reader in the third, and one naming no thread (the main one).
    await sessionRun(f, row, second, "running");
    await sessionRun(f, row, third, "done");
    const waiting = (threadId?: string) =>
      f.db.insert(schema.notifications).values({
        orgId: f.org.id,
        userId: f.owner.id,
        kind: "approval",
        waiting: true,
        groupKey: `approval:${crypto.randomUUID()}`,
        source: { channelId: row.channelId, ...(threadId ? { threadId } : {}) },
      });
    await waiting(third);
    await waiting();
    expect((await list()).map((c) => c.work)).toEqual(["waiting", "working", "waiting"]);
    // Another reader has nothing waiting on them, and no reader reads only what runs.
    expect((await codeSessionConversations(f.db, row)).map((c) => c.work)).toEqual(["idle", "working", "idle"]);
    // The session's page carries the same list.
    expect((await getCodeSession(f.db, f.owner.id, f.org.id, row.id)).conversations).toEqual(await list());
  });

  test("its agent's brief says which conversation it is in, and the install line only on the main one's first turn", async () => {
    const { row } = await session();
    await f.db
      .update(schema.codeSessions)
      .set({ setupCommand: "bun install" })
      .where(eq(schema.codeSessions.id, row.id));
    const brief = async (options: { first?: boolean; conversation?: number }) =>
      (await codeSessionBrief(f.db, f.org.id, row.channelId, f.agent.id, options)) ?? "";
    const IDENTITY = "This is the session's conversation 2, opened beside its main one";
    const INSTALL = "The worktree is new: install the project first if it needs it (`bun install`).";
    expect(await brief({ first: true })).toContain(INSTALL);
    expect(await brief({ first: true })).not.toContain("opened beside its main one");
    expect(await brief({})).not.toContain(INSTALL);
    const second = await brief({ first: true, conversation: 2 });
    expect(second).toContain(
      `${IDENTITY}: the person reads each conversation apart, and this one starts without the others' history.`,
    );
    expect(second).not.toContain(INSTALL);
    // 1 or less is the main one.
    expect(await brief({ conversation: 1 })).not.toContain("opened beside its main one");
  });
});

describe("a push and its checks", () => {
  test("a push of the session's branch records the conversation of whoever has the worktree", async () => {
    const { row } = await session();
    const second = await conversationRoot(f, row, 2);
    const third = await conversationRoot(f, row, 3);
    const push = (refs: string[], extra: Partial<Parameters<typeof recordCodeSessionPush>[1]> = {}) =>
      recordCodeSessionPush(f.db, { orgId: f.org.id, agentId: f.agent.id, repo: "Acme/App", refs, ...extra });
    const pushed = async () => (await sessionNow(f, row.id)).pushThreadId;
    // Nobody has it: the main one.
    await push([`refs/heads/${BRANCH}`]);
    expect(await pushed()).toBe(row.rootMessageId);
    // A live write task of the third.
    const task = await queuedTask(f, row, { threadRootId: third });
    await push([`refs/heads/${BRANCH}`]);
    expect(await pushed()).toBe(third);
    await f.db
      .update(schema.machineTasks)
      .set({ status: "done", endedAt: new Date() })
      .where(eq(schema.machineTasks.id, task.id));
    // The run holding the write, in the second.
    const run = await sessionRun(f, row, second);
    await claimCodeSessionWrite(f.db, row, run.id);
    await push([`refs/heads/${BRANCH}`]);
    expect(await pushed()).toBe(second);

    // Anything but a push of exactly this session's branch, by its agent, changes nothing.
    await f.db.update(schema.codeSessions).set({ pushThreadId: null }).where(eq(schema.codeSessions.id, row.id));
    await push([`refs/heads/${BRANCH}`, "refs/heads/agentes/dev/other-9f9f"]);
    await push([`refs/tags/${BRANCH}`]);
    await push(["refs/heads/agentes/dev/other-9f9f"]);
    await push([`refs/heads/${BRANCH}`], { agentId: crypto.randomUUID() });
    await push([`refs/heads/${BRANCH}`], { repo: "acme/site" });
    expect(await pushed()).toBeNull();
    // Two refs of the one branch are one push of it.
    await push([`refs/heads/${BRANCH}`, `refs/heads/${BRANCH}`]);
    expect(await pushed()).toBe(second);
    // A closed session isn't pushed to any more.
    await f.db
      .update(schema.codeSessions)
      .set({ pushThreadId: null, archivedAt: new Date() })
      .where(eq(schema.codeSessions.id, row.id));
    await push([`refs/heads/${BRANCH}`]);
    expect(await pushed()).toBeNull();
  });

  test("a failing check is told in the conversation that pushed, once per check and commit across the session", async () => {
    const { row } = await session();
    await f.db.insert(schema.githubAppInstallations).values({
      orgId: f.org.id,
      installationId: 7,
      accountLogin: "acme",
      accountType: "Organization",
      createdByUserId: f.owner.id,
    });
    const second = await conversationRoot(f, row, 2);
    const earlier = await sessionRun(f, row, second, "done");
    await f.db.update(schema.codeSessions).set({ pushThreadId: second }).where(eq(schema.codeSessions.id, row.id));

    const deliver = async (name = "lint") => {
      await queueGitHubAppEvent(f.db, {
        event: "check_run",
        delivery: crypto.randomUUID(),
        slug: "agentes-chat",
        payload: {
          installation: { id: 7 },
          repository: { full_name: "acme/app" },
          sender: { id: 41898282, login: "github-actions[bot]", type: "Bot" },
          action: "completed",
          check_run: {
            name,
            head_sha: BASE_SHA,
            status: "completed",
            conclusion: "failure",
            html_url: "https://github.com/acme/app/runs/5",
            output: { title: "2 problems found", summary: "src/login.ts" },
            app: { slug: "github-actions" },
            check_suite: { head_branch: BRANCH, head_sha: BASE_SHA },
            pull_requests: [{ number: 12, head: { ref: BRANCH, sha: BASE_SHA } }],
          },
        },
      });
      const jobs = await f.db
        .select()
        .from(schema.outbox)
        .where(and(eq(schema.outbox.kind, GITHUB_EVENT_JOB), eq(schema.outbox.status, "pending")));
      for (const job of jobs) {
        await f.handlers[GITHUB_EVENT_JOB]?.(job, { finalAttempt: false });
        await f.db.update(schema.outbox).set({ status: "done" }).where(eq(schema.outbox.id, job.id));
      }
    };
    const notices = () =>
      f.db
        .select()
        .from(schema.messages)
        .where(
          and(
            eq(schema.messages.channelId, row.channelId),
            sql`${schema.messages.meta}->'notice'->>'kind' = 'github_check'`,
          ),
        )
        .orderBy(schema.messages.createdAt);

    await deliver();
    const [notice] = await notices();
    expect(notice).toMatchObject({ threadId: second, authorAgentId: f.agent.id });
    // It goes on from that conversation's last run.
    expect((notice?.meta.notice as { refs?: Record<string, string> } | undefined)?.refs?.runId).toBe(earlier.id);
    const [woke] = await f.db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.triggerMessageId, notice?.id ?? ""));
    expect(woke).toMatchObject({ channelId: row.channelId, threadRootId: second });

    // The branch pushed from the main one since: the same check on the same commit isn't told again, anywhere.
    await f.db
      .update(schema.codeSessions)
      .set({ pushThreadId: row.rootMessageId })
      .where(eq(schema.codeSessions.id, row.id));
    await deliver();
    expect(await notices()).toHaveLength(1);
    // Another check is news, in the conversation that pushed now.
    await deliver("test");
    expect((await notices()).map((m) => m.threadId)).toEqual([second, row.rootMessageId]);
  });
});
