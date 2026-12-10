import { afterEach, describe, expect, test } from "bun:test";
import { createChannel, createIssue, createIssueToolSource, listIssues, listIssuesPage, updateIssue } from "../src";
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

  test("an agent scans matches in batches through its reach, in order, with a proven total", async () => {
    f = await setup();
    const deps = { db: f.db, pubsub: f.pubsub };
    const ana = person(f.owner.id);
    const secret = await createChannel(f.db, f.owner.id, f.org.id, { name: "secret", visibility: "private" });
    for (let n = 1; n <= 15; n++) {
      await createIssue(deps, ana, f.org.id, { title: `Visible early ${String(n).padStart(2, "0")}` });
    }
    for (let n = 1; n <= 205; n++) {
      await createIssue(deps, ana, f.org.id, {
        title: `Hidden ${String(n).padStart(3, "0")}`,
        channelId: secret.id,
      });
    }
    for (let n = 1; n <= 20; n++) {
      await createIssue(deps, ana, f.org.id, { title: `Visible late ${String(n).padStart(2, "0")}` });
    }
    const actor = { type: "agent" as const, agentId: f.agent.id, channelId: f.general.id };
    const first = await listIssuesPage(f.db, actor, f.org.id, { limit: 30 });
    expect(first.total).toBe(35);
    expect(first.totalComplete).toBe(true);
    expect(first.issues.map((i) => i.title)).toEqual([
      ...Array.from({ length: 20 }, (_, i) => `Visible late ${String(20 - i).padStart(2, "0")}`),
      ...Array.from({ length: 10 }, (_, i) => `Visible early ${String(15 - i).padStart(2, "0")}`),
    ]);

    const second = await listIssuesPage(f.db, actor, f.org.id, { limit: 30, offset: 30 });
    expect(second.total).toBe(35);
    expect(second.totalComplete).toBe(true);
    expect(second.issues.map((i) => i.title)).toEqual([
      "Visible early 05",
      "Visible early 04",
      "Visible early 03",
      "Visible early 02",
      "Visible early 01",
    ]);

    const list = await listTool(f);
    const { content } = await list({});
    expect(content).toContain("30 of 35 tasks shown");
    expect(content).toContain("offset 30");
  }, 120_000);
});
