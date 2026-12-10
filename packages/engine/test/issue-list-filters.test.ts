import { afterEach, describe, expect, test } from "bun:test";
import { createIssue, createIssueToolSource, listIssues, updateIssue } from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
});

const person = (userId: string) => ({ type: "person" as const, userId });

async function listTool(fixture: Fixture) {
  const ctx = {
    db: fixture.db,
    orgId: fixture.org.id,
    agentId: fixture.agent.id,
    runId: crypto.randomUUID(),
    channelId: fixture.general.id,
    threadRootId: crypto.randomUUID(),
    triggerMessageId: crypto.randomUUID(),
  };
  const tool = (await createIssueToolSource(fixture.artifactDeps).tools(ctx)).find((t) => t.name === "list_issues");
  if (!tool) throw new Error("no list_issues");
  return (input: Record<string, unknown>) => tool.execute(input, ctx);
}

describe("list_issues filters", () => {
  test("each line shows the priority and the labels", async () => {
    f = await setup();
    const deps = { db: f.db, pubsub: f.pubsub };
    await createIssue(deps, person(f.owner.id), f.org.id, {
      title: "Login quebra no Safari",
      priority: "high",
      labels: ["Bug", "Pronto"],
    });
    await createIssue(deps, person(f.owner.id), f.org.id, { title: "Sem extras" });
    const list = await listTool(f);
    const { content } = await list({});
    expect(content).toContain("#1 [todo] Login quebra no Safari [priority: high] [labels: bug, pronto]");
    expect(content).toContain("#2 [todo] Sem extras [priority: normal]");
  });

  test("labels matches any of them, in any capitals", async () => {
    f = await setup();
    const deps = { db: f.db, pubsub: f.pubsub };
    await createIssue(deps, person(f.owner.id), f.org.id, { title: "Falha no login", labels: ["bug"] });
    await createIssue(deps, person(f.owner.id), f.org.id, { title: "Fila travada", labels: ["urgent"] });
    await createIssue(deps, person(f.owner.id), f.org.id, { title: "Tela nova", labels: ["feature"] });
    const list = await listTool(f);
    const { content } = await list({ labels: ["BUG", "urgent"] });
    expect(content).toContain("Falha no login");
    expect(content).toContain("Fila travada");
    expect(content).not.toContain("Tela nova");
    // The query itself takes the same filter.
    expect((await listIssues(f.db, person(f.owner.id), f.org.id, { labels: ["Feature"] })).map((i) => i.title)).toEqual(
      ["Tela nova"],
    );
  });

  test("priority filters the list", async () => {
    f = await setup();
    const deps = { db: f.db, pubsub: f.pubsub };
    await createIssue(deps, person(f.owner.id), f.org.id, { title: "Urgente", priority: "high" });
    await createIssue(deps, person(f.owner.id), f.org.id, { title: "Comum", priority: "normal" });
    await createIssue(deps, person(f.owner.id), f.org.id, { title: "Depois", priority: "low" });
    const list = await listTool(f);
    const { content } = await list({ priority: "high" });
    expect(content).toContain("Urgente");
    expect(content).not.toContain("Comum");
    expect(content).not.toContain("Depois");
  });

  test("due filters overdue open tasks or tasks due by a day", async () => {
    f = await setup();
    const deps = { db: f.db, pubsub: f.pubsub };
    await createIssue(deps, person(f.owner.id), f.org.id, { title: "Atrasada", dueDate: "2020-01-01" });
    const done = await createIssue(deps, person(f.owner.id), f.org.id, {
      title: "Concluída atrasada",
      dueDate: "2020-01-02",
    });
    await updateIssue(deps, person(f.owner.id), f.org.id, done.id, { status: "done" });
    await createIssue(deps, person(f.owner.id), f.org.id, { title: "Futura", dueDate: "2999-01-01" });
    await createIssue(deps, person(f.owner.id), f.org.id, { title: "Sem prazo" });
    const list = await listTool(f);

    const overdue = await list({ due: "overdue" });
    expect(overdue.content).toContain("Atrasada");
    expect(overdue.content).not.toContain("Concluída atrasada");
    expect(overdue.content).not.toContain("Futura");
    expect(overdue.content).not.toContain("Sem prazo");

    const dueBy = await list({ due: "2026-12-31" });
    expect(dueBy.content).toContain("Atrasada");
    expect(dueBy.content).not.toContain("Futura");
    expect(dueBy.content).not.toContain("Sem prazo");
  });

  test("says how many match and offset reads the rest, 30 at a time", async () => {
    f = await setup();
    const deps = { db: f.db, pubsub: f.pubsub };
    for (let n = 1; n <= 35; n++) {
      await createIssue(deps, person(f.owner.id), f.org.id, {
        title: `Tarefa ${String(n).padStart(2, "0")}`,
      });
    }
    const list = await listTool(f);
    const first = await list({});
    const firstNumbers = [...first.content.matchAll(/^#(\d+) \[/gm)].map((m) => Number(m[1]));
    expect(firstNumbers).toHaveLength(30);
    expect(first.content).toContain("30 of 35 tasks shown");
    expect(first.content).toContain("offset 30");

    const second = await list({ offset: 30 });
    const secondNumbers = [...second.content.matchAll(/^#(\d+) \[/gm)].map((m) => Number(m[1]));
    expect(secondNumbers).toHaveLength(5);
    expect(new Set([...firstNumbers, ...secondNumbers]).size).toBe(35);
    expect(second.content).not.toContain("More:");
  });
});
