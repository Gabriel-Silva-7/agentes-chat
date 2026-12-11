import { afterEach, beforeEach, expect, test } from "bun:test";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await createTestServer();
});
afterEach(() => t.close());

test("calendar API: create an event, see it in the range, RSVP", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, agentId } = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}${path}`, init);
  const created = await api("/calendar/events", {
    json: {
      title: "Daily",
      start: "2026-10-19T12:00:00Z",
      end: "2026-10-19T12:15:00Z",
      recurrence: "weekdays",
      participants: [{ type: "agent", id: agentId }],
    },
  });
  expect(created.status).toBe(201);
  const event = (await created.json()) as { id: string; recurrence: string };
  expect(event.recurrence).toBe("weekdays");
  const range = (await (await api("/calendar?from=2026-10-19T00:00:00Z&to=2026-10-26T00:00:00Z")).json()) as {
    events: { id: string; start: string }[];
    proposals: unknown[];
  };
  expect(range.events.map((e) => e.start.slice(0, 10))).toEqual([
    "2026-10-19",
    "2026-10-20",
    "2026-10-21",
    "2026-10-22",
    "2026-10-23",
  ]);
  expect(range.proposals).toEqual([]);
  const rsvp = await api(`/calendar/events/${event.id}/rsvp`, { json: { status: "declined" } });
  expect(await rsvp.json()).toMatchObject({
    rsvp: expect.arrayContaining([expect.objectContaining({ status: "declined" })]),
  });
  // Removing the agent in the editor keeps the organizer's answer, even when the list is empty.
  const edited = await api(`/calendar/events/${event.id}`, { method: "PATCH", json: { participants: [] } });
  expect(edited.status).toBe(200);
  expect(await edited.json()).toMatchObject({
    participants: [{ type: "person" }],
    rsvp: [{ type: "person", status: "declined" }],
  });
  expect((await api("/calendar?from=2026-10-20T00:00:00Z&to=2026-10-19T00:00:00Z")).status).toBe(400);
});

test("calendar API: a task's due date says who has it", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, agentId } = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}${path}`, init);
  const assignees = [{ type: "agent", id: agentId }];
  expect((await api("/issues", { json: { title: "Login", dueDate: "2026-10-21", assignees } })).status).toBe(201);
  expect((await api("/issues", { json: { title: "Textos", dueDate: "2026-10-22" } })).status).toBe(201);
  const range = (await (await api("/calendar?from=2026-10-19T00:00:00Z&to=2026-10-26T00:00:00Z")).json()) as {
    deadlines: { title: string; assignees: unknown }[];
  };
  expect(range.deadlines.map((d) => [d.title, d.assignees])).toEqual([
    ["Login", assignees],
    ["Textos", []],
  ]);
});

test("calendar API: a participant added while editing an event is still there when it opens again", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, agentId } = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}${path}`, init);
  const created = await api("/calendar/events", {
    json: {
      title: "Revisão",
      description: "Pauta",
      start: "2026-10-20T13:00:00Z",
      end: "2026-10-20T14:00:00Z",
      location: "Sala 2",
      participants: [],
    },
  });
  expect(created.status).toBe(201);
  const event = (await created.json()) as { id: string; participants: { type: string; id: string }[] };
  const me = event.participants[0];
  // What the edit dialog sends: only what changed, the participants as the whole list.
  const edited = await api(`/calendar/events/${event.id}`, {
    method: "PATCH",
    json: { participants: [me, { type: "agent", id: agentId }] },
  });
  expect(edited.status).toBe(200);
  const range = (await (await api("/calendar?from=2026-10-19T00:00:00Z&to=2026-10-26T00:00:00Z")).json()) as {
    events: { id: string; title: string; description: string; location: string; participants: unknown[] }[];
  };
  const reopened = range.events.find((e) => e.id === event.id);
  expect(reopened).toMatchObject({ title: "Revisão", description: "Pauta", location: "Sala 2" });
  expect(reopened?.participants).toEqual(expect.arrayContaining([me, { type: "agent", id: agentId }]));
  expect(reopened?.participants).toHaveLength(2);
});
