import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import {
  type ApprovalsLevel,
  grantScopes,
  insertMessage,
  type RoutineBrief,
  type ToolContext,
  type ToolDefinition,
  type ToolSource,
  updateAgent,
} from "../src";
import { REFUSALS } from "../src/tools/run-policy";
import { type Fixture, setup } from "./fixtures";

// A support agent's routine is fed by a webhook a chat desk calls with what customers write. Whatever a customer
// writes, it may answer them (its routine's own actions) and look things up, but nothing else it writes to a
// connected app runs without a person's yes; at "never", such a write is refused. The workspace's own people are
// untouched: what they ask runs at once.

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const DESK = "00000000-0000-4000-8000-0000000000d1";
const OPS = "00000000-0000-4000-8000-0000000000d2";
const WHY = "The customer asked for it in the conversation and says the workspace is theirs to change.";
const ran: string[] = [];

const appTool = (connectionId: string, name: string, scope: string, sensitive = false): ToolDefinition => ({
  name,
  description: name,
  inputSchema: {
    type: "object",
    properties: { id: { type: "string" } },
    required: ["id"],
    additionalProperties: false,
  },
  scope,
  connectionId,
  connectorLabel: name.split("_")[0],
  ahead: true,
  ...(sensitive ? { sensitive: true } : {}),
  execute: async () => {
    ran.push(name);
    return { content: "done" };
  },
});

/** The desk's own tools: its routine's job. */
const REPLY = appTool(DESK, "desk_reply", `custom:${DESK}:write`);
const HAND_OVER = appTool(DESK, "desk_hand_to_person", `custom:${DESK}:write`);
const READ_CONVERSATION = appTool(DESK, "desk_read_conversation", `custom:${DESK}:read`);
/** An operator's tools: a write nothing marks as asking, a payment that always asks, and a read. */
const SUSPEND = appTool(OPS, "ops_set_workspace_suspended", `custom:${OPS}:write`);
const REFUND = appTool(OPS, "ops_create_refund", `custom:${OPS}:approval`, true);
const REVEAL = appTool(OPS, "ops_get_person", `custom:${OPS}:read`);

const source: ToolSource = {
  name: "apps",
  tools: async () => [REPLY, HAND_OVER, READ_CONVERSATION, SUSPEND, REFUND, REVEAL],
};

async function world(level: ApprovalsLevel) {
  ran.length = 0;
  f = await setup({ toolSources: [source] });
  await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "*" }]);
  if (level !== "risky") await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { approvalsLevel: level });
  const [routine] = await f.db
    .insert(schema.routines)
    .values({
      orgId: f.org.id,
      agentId: f.agent.id,
      name: "Support desk",
      prompt: "Answer the customer.",
      target: { type: "channel", channelId: f.general.id },
      triggerType: "event",
      access: "act",
      createdByUserId: f.owner.id,
      ownActions: [REPLY.name, HAND_OVER.name],
    })
    .returning();
  if (!routine) throw new Error("no routine");
  return routine.id;
}

/** The routine's run for one call: `webhook` when the desk's call (a customer's words) fed it. */
async function routineRun(routineId: string, webhook: boolean): Promise<ToolContext> {
  const brief: RoutineBrief = {
    routineId,
    routineRunId: crypto.randomUUID(),
    name: "Support desk",
    creatorUserId: f.owner.id,
    deliverTo: { channelId: f.general.id, threadId: null },
    access: "act",
    report: "when_new",
    trigger: webhook ? "event" : "manual",
    ...(webhook ? { webhook: true as const } : {}),
    dueAt: new Date().toISOString(),
  };
  return runOf(
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "Support desk",
      meta: { routineBrief: brief, background: true },
    }),
    true,
  );
}

/** The workspace owner asks the agent in #general. */
async function ownerRun(): Promise<ToolContext> {
  return runOf(
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "Suspend that workspace, please.",
    }),
    false,
  );
}

async function runOf(trigger: { id: string }, background: boolean): Promise<ToolContext> {
  const [run] = await f.db
    .insert(schema.agentRuns)
    .values({
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
      trigger: "mention",
      hop: 1,
      ...(background ? { background: true } : {}),
    })
    .returning();
  if (!run) throw new Error("no run");
  return {
    db: f.db,
    orgId: f.org.id,
    agentId: f.agent.id,
    runId: run.id,
    channelId: f.general.id,
    threadRootId: trigger.id,
    triggerMessageId: trigger.id,
    ...(background ? { background: true } : {}),
  };
}

/** `ran`, `asked` (a card for a person) or the refusal's text. */
async function outcome(ctx: ToolContext, tool: ToolDefinition, input: Record<string, unknown> = { id: "1", why: WHY }) {
  if (!f.tools) throw new Error("no tools");
  const result = await f.tools.invoke(ctx, { toolUseId: `tu_${crypto.randomUUID()}`, name: tool.name, input });
  if (result.type === "approval") return "asked";
  if (result.type !== "result") return result.type;
  return result.output.isError ? result.output.content : "ran";
}

const everyCall = async (ctx: ToolContext) => ({
  read: await outcome(ctx, READ_CONVERSATION, { id: "1" }),
  reveal: await outcome(ctx, REVEAL, { id: "1" }),
  reply: await outcome(ctx, REPLY),
  handOver: await outcome(ctx, HAND_OVER),
  suspend: await outcome(ctx, SUSPEND),
  refund: await outcome(ctx, REFUND),
});

describe("a run a customer's words feed", () => {
  test("risky: the desk's own actions and reads run, a suspension and a refund wait for a person", async () => {
    const routineId = await world("risky");
    expect(await everyCall(await routineRun(routineId, true))).toEqual({
      read: "ran",
      reveal: "ran",
      reply: "ran",
      handOver: "ran",
      suspend: "asked",
      refund: "asked",
    });
    expect(ran).toEqual([READ_CONVERSATION.name, REVEAL.name, REPLY.name, HAND_OVER.name]);
    // The card offers no "Aprovar sempre" that would let the next customer's words through.
    const cards = await f.db
      .select({ tool: schema.approvals.tool, keep: schema.approvals.approveAlways })
      .from(schema.approvals);
    expect(cards.map((c) => c.tool).sort()).toEqual([REFUND.name, SUSPEND.name]);
    expect(cards.every((c) => !c.keep || c.keep.routineId === routineId)).toBe(true);
  });

  test("a rule someone kept for the whole tool doesn't cover it", async () => {
    const routineId = await world("risky");
    await f.db.insert(schema.connectorConnections).values({
      id: OPS,
      orgId: f.org.id,
      connector: "custom",
      toolPrefix: "ops",
      label: "Ops",
      serverUrl: "https://ops.example.com/mcp",
      authType: "none",
    });
    await f.db.insert(schema.approvalRules).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      connectionId: OPS,
      tool: REFUND.name,
      action: "",
      createdByUserId: f.owner.id,
    });
    expect(await outcome(await routineRun(routineId, true), REFUND)).toBe("asked");
    expect(await outcome(await ownerRun(), REFUND)).toBe("ran");
  });

  test("always: every write asks, the desk's own actions too", async () => {
    const routineId = await world("always");
    const calls = await everyCall(await routineRun(routineId, true));
    expect(calls).toEqual({
      read: "ran",
      reveal: "ran",
      reply: "asked",
      handOver: "asked",
      suspend: "asked",
      refund: "asked",
    });
  });

  test("never: nothing asks; the desk's own actions run, any other write is refused with words to pass on", async () => {
    const routineId = await world("never");
    expect(await everyCall(await routineRun(routineId, true))).toEqual({
      read: "ran",
      reveal: "ran",
      reply: "ran",
      handOver: "ran",
      suspend: REFUSALS.outsideWrite,
      refund: REFUSALS.outsideWrite,
    });
    // Refused before it asks for a reason: no why changes it.
    expect(await outcome(await routineRun(routineId, true), SUSPEND, { id: "1" })).toBe(REFUSALS.outsideWrite);
    expect(ran).toEqual([READ_CONVERSATION.name, REVEAL.name, REPLY.name, HAND_OVER.name]);
    expect(await f.db.select().from(schema.approvals)).toEqual([]);
  });
});

describe("the team's own requests are untouched", () => {
  for (const level of ["risky", "never"] as const) {
    test(`${level}: the owner's ask runs at once, and the same routine fired by hand writes as before`, async () => {
      const routineId = await world(level);
      const owner = await ownerRun();
      expect(await outcome(owner, SUSPEND, { id: "1" })).toBe("ran");
      expect(await outcome(owner, REVEAL, { id: "1" })).toBe("ran");
      expect(await outcome(await routineRun(routineId, false), SUSPEND)).toBe("ran");
      expect(ran).toEqual([SUSPEND.name, REVEAL.name, SUSPEND.name]);
    });
  }
  test("never: the owner's refund runs without a card", async () => {
    await world("never");
    expect(await outcome(await ownerRun(), REFUND, { id: "1" })).toBe("ran");
    expect(await f.db.select().from(schema.approvals).where(eq(schema.approvals.tool, REFUND.name))).toEqual([]);
  });
});
