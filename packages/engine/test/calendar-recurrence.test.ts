import { afterEach, describe, expect, test } from "bun:test";
import { userTopic } from "@agenteschat/adapters";
import { schema } from "@agenteschat/db";
import {
  addChannelMember,
  calendarRange,
  confirmCalendarProposal,
  createCalendarEvent,
  deleteCalendarEvent,
  drainOutbox,
  ForbiddenError,
  postPersonMessage,
  proposeCalendarEvent,
  respondToEvent,
  updateCalendarEvent,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const SP = "America/Sao_Paulo";
const deps = () => ({ db: f.db, pubsub: f.pubsub });
const range = async (from = "2026-10-01T00:00:00Z", to = "2026-11-30T00:00:00Z") =>
  (await calendarRange(deps(), f.owner.id, f.org.id, from, to)).events;

/** Mondays and Wednesdays at 10:00 São Paulo, every 2 weeks, from Mon 12/10 until 25/11. */
async function series() {
  return createCalendarEvent(deps(), f.owner.id, f.org.id, {
    title: "Sync",
    start: "2026-10-12T13:00:00Z",
    end: "2026-10-12T13:30:00Z",
    timezone: SP,
    rule: { freq: "weekly", interval: 2, byWeekday: ["MO", "WE"], until: "2026-11-25" },
    participants: [],
  });
}

describe("repeating events", () => {
  test("a rule expands in the range; the view carries the rule and each occurrence's start", async () => {
    f = await setup();
    const created = await series();
    expect(created).toMatchObject({
      recurrence: "custom",
      rule: { freq: "weekly", interval: 2 },
      seriesId: created.id,
    });
    const list = await range();
    expect(list.map((e) => e.start)).toEqual([
      "2026-10-12T13:00:00.000Z",
      "2026-10-14T13:00:00.000Z",
      "2026-10-26T13:00:00.000Z",
      "2026-10-28T13:00:00.000Z",
      "2026-11-09T13:00:00.000Z",
      "2026-11-11T13:00:00.000Z",
      "2026-11-23T13:00:00.000Z",
      "2026-11-25T13:00:00.000Z",
    ]);
    expect(list.every((e) => e.occurrenceStart === e.start && e.seriesId === created.id)).toBe(true);
    // The legacy presets still work and read back as presets.
    const daily = await createCalendarEvent(deps(), f.owner.id, f.org.id, {
      title: "Standup",
      start: "2026-10-19T12:00:00Z",
      end: "2026-10-19T12:15:00Z",
      timezone: SP,
      recurrence: "weekdays",
      participants: [],
    });
    expect(daily).toMatchObject({ recurrence: "weekdays", rule: { freq: "weekly" } });
  });

  test('"só este" edits one occurrence; "este e os próximos" splits the series; deletes by scope', async () => {
    f = await setup();
    const created = await series();
    const [, second, third] = await range();
    const moved = await updateCalendarEvent(deps(), f.owner.id, f.org.id, created.id, {
      scope: "this",
      occurrenceStart: second?.occurrenceStart ?? "",
      title: "Sync (remarcado)",
      start: "2026-10-14T17:00:00Z",
      end: "2026-10-14T17:30:00Z",
    });
    expect(moved).toMatchObject({ seriesId: created.id, occurrenceStart: second?.occurrenceStart });
    let list = await range();
    expect(list).toHaveLength(8);
    expect(list.find((e) => e.title === "Sync (remarcado)")?.start).toBe("2026-10-14T17:00:00.000Z");
    expect(list.some((e) => e.start === "2026-10-14T13:00:00.000Z")).toBe(false);

    const next = await updateCalendarEvent(deps(), f.owner.id, f.org.id, created.id, {
      scope: "following",
      occurrenceStart: third?.occurrenceStart ?? "",
      title: "Sync novo",
    });
    expect(next.id).not.toBe(created.id);
    list = await range();
    expect(list).toHaveLength(8);
    expect(list.filter((e) => e.title === "Sync").map((e) => e.start)).toEqual(["2026-10-12T13:00:00.000Z"]);
    expect(list.filter((e) => e.title === "Sync novo")).toHaveLength(6);
    expect(list.filter((e) => e.title === "Sync novo").every((e) => e.seriesId === next.id)).toBe(true);
    // The edited one before the split stays with the old series.
    expect(list.find((e) => e.title === "Sync (remarcado)")?.seriesId).toBe(created.id);

    const newer = list.filter((e) => e.seriesId === next.id);
    await deleteCalendarEvent(deps(), f.owner.id, f.org.id, next.id, {
      scope: "this",
      occurrenceStart: newer[1]?.occurrenceStart ?? "",
    });
    expect((await range()).filter((e) => e.seriesId === next.id)).toHaveLength(5);
    await deleteCalendarEvent(deps(), f.owner.id, f.org.id, next.id, {
      scope: "following",
      occurrenceStart: newer[3]?.occurrenceStart ?? "",
    });
    expect((await range()).filter((e) => e.seriesId === next.id).map((e) => e.start)).toEqual([
      "2026-10-26T13:00:00.000Z",
      "2026-11-09T13:00:00.000Z",
    ]);
    await deleteCalendarEvent(deps(), f.owner.id, f.org.id, created.id, { scope: "all" });
    expect((await range()).filter((e) => e.seriesId === created.id)).toEqual([]);

    // Others can't change someone else's event.
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    await expect(updateCalendarEvent(deps(), bia.id, f.org.id, next.id, { title: "x" })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
  });

  test("a guest change respects the occurrence scope, including for someone removed from just one day", async () => {
    f = await setup();
    const guest = await addMember(f.db, f.org.id, "member", "bia");
    const created = await series();
    const edit = (scope: "all" | "this" | "following", day: string, invited: boolean) =>
      updateCalendarEvent(deps(), f.owner.id, f.org.id, created.id, {
        scope,
        occurrenceStart: `${day}T13:00:00Z`,
        participants: invited ? [{ type: "person", id: guest.id }] : [],
      });
    const guestDays = async () =>
      (await calendarRange(deps(), guest.id, f.org.id, "2026-10-01T00:00:00Z", "2026-11-01T00:00:00Z")).events.map(
        (e) => e.start.slice(0, 10),
      );
    await edit("all", "2026-10-12", true);
    expect(await guestDays()).toEqual(["2026-10-12", "2026-10-14", "2026-10-26", "2026-10-28"]);
    await edit("this", "2026-10-14", false);
    expect(await guestDays()).toEqual(["2026-10-12", "2026-10-26", "2026-10-28"]);
    await edit("following", "2026-10-26", false);
    expect(await guestDays()).toEqual(["2026-10-12"]);
    expect((await range()).filter((e) => e.start.startsWith("2026-10-"))).toHaveLength(4);
  });

  test("a new repeat count starts at the selected occurrence and a later split keeps the remainder", async () => {
    f = await setup();
    const created = await series();
    const next = await updateCalendarEvent(deps(), f.owner.id, f.org.id, created.id, {
      scope: "following",
      occurrenceStart: "2026-10-26T13:00:00Z",
      rule: { freq: "daily", count: 3 },
    });
    const days = async (id: string) => (await range()).filter((e) => e.id === id).map((e) => e.start.slice(0, 10));
    expect(await days(next.id)).toEqual(["2026-10-26", "2026-10-27", "2026-10-28"]);
    const rest = await updateCalendarEvent(deps(), f.owner.id, f.org.id, next.id, {
      scope: "following",
      occurrenceStart: "2026-10-27T13:00:00Z",
      title: "Standup",
    });
    expect(await days(rest.id)).toEqual(["2026-10-27", "2026-10-28"]);
  });

  test('"todos" moves every occurrence when the time changes', async () => {
    f = await setup();
    const created = await series();
    const [, second] = await range();
    await updateCalendarEvent(deps(), f.owner.id, f.org.id, created.id, {
      scope: "all",
      occurrenceStart: second?.occurrenceStart ?? "",
      start: "2026-10-14T14:00:00Z",
      end: "2026-10-14T14:30:00Z",
    });
    const list = await range();
    expect(list).toHaveLength(8);
    expect(list.every((e) => e.start.endsWith("T14:00:00.000Z"))).toBe(true);
  });

  test("all-day events over several days, in the event's time zone", async () => {
    f = await setup();
    const trip = await createCalendarEvent(deps(), f.owner.id, f.org.id, {
      title: "Viagem",
      allDay: true,
      startDate: "2026-10-20",
      endDate: "2026-10-22",
      timezone: SP,
      participants: [],
    });
    expect(trip).toMatchObject({
      allDay: true,
      startDate: "2026-10-20",
      endDate: "2026-10-22",
      start: "2026-10-20T03:00:00.000Z",
      end: "2026-10-23T03:00:00.000Z",
    });
    expect((await range("2026-10-21T12:00:00Z", "2026-10-21T13:00:00Z")).map((e) => e.title)).toEqual(["Viagem"]);
    expect(await range("2026-10-23T04:00:00Z", "2026-10-24T00:00:00Z")).toEqual([]);
    // A yearly all-day (a birthday).
    const birthday = await createCalendarEvent(deps(), f.owner.id, f.org.id, {
      title: "Aniversário",
      allDay: true,
      startDate: "2026-11-02",
      timezone: SP,
      rule: { freq: "yearly" },
      participants: [],
    });
    const years = (
      await calendarRange(deps(), f.owner.id, f.org.id, "2026-10-15T00:00:00Z", "2027-11-15T00:00:00Z")
    ).events
      .filter((e) => e.seriesId === birthday.id)
      .map((e) => e.startDate);
    expect(years).toEqual(["2026-11-02", "2027-11-02"]);
  });

  test("an agent can propose a repeating event; confirming creates the series", async () => {
    f = await setup();
    const question = await postPersonMessage(deps() as never, f.owner.id, f.org.id, f.general.id, { body: "@dev oi" });
    await drainOutbox(f.db, f.handlers);
    const [run] = await f.db.select().from((await import("@agenteschat/db")).schema.agentRuns);
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { agentId: f.agent.id }).catch(() => undefined);
    const proposal = await proposeCalendarEvent(
      deps(),
      {
        orgId: f.org.id,
        agentId: f.agent.id,
        runId: run?.id ?? "",
        channelId: f.general.id,
        threadRootId: question.id,
        triggerMessageId: question.id,
      },
      {
        title: "1:1",
        start: "2026-10-20T13:00:00Z",
        end: "2026-10-20T13:30:00Z",
        participants: [],
        recurrence: { freq: "weekly", interval: 2 },
      },
    );
    expect(proposal.rule).toEqual({ freq: "weekly", interval: 2 });
    const event = await confirmCalendarProposal(deps(), f.owner.id, f.org.id, proposal.id);
    expect(event.rule).toMatchObject({ freq: "weekly", interval: 2, start: "2026-10-20" });
  });
});

describe("editing who takes part", () => {
  const who = (list: { type: string; id: string }[]) => list.map((p) => `${p.type}:${p.id}`).sort();

  test("adding someone invites them and keeps everyone else, their answers and the event's other fields", async () => {
    f = await setup();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const caio = await addMember(f.db, f.org.id, "member", "caio");
    const invited: string[] = [];
    f.pubsub.subscribe(userTopic(f.org.id, caio.id), (e) => invited.push(e.type));
    const event = await createCalendarEvent(deps(), f.owner.id, f.org.id, {
      title: "Planejamento",
      description: "Pauta",
      location: "Sala 2",
      start: "2026-10-20T13:00:00Z",
      end: "2026-10-20T14:00:00Z",
      participants: [{ type: "person", id: bia.id }],
    });
    await respondToEvent(deps(), bia.id, f.org.id, event.id, "accepted");
    const me = { type: "person" as const, id: f.owner.id };
    const edited = await updateCalendarEvent(deps(), f.owner.id, f.org.id, event.id, {
      participants: [
        me,
        { type: "person", id: bia.id },
        { type: "person", id: caio.id },
        { type: "agent", id: f.agent.id },
      ],
    });
    expect(who(edited.participants)).toEqual(
      who([me, { type: "person", id: bia.id }, { type: "person", id: caio.id }, { type: "agent", id: f.agent.id }]),
    );
    const [reopened] = await range();
    expect(reopened).toMatchObject({ title: "Planejamento", description: "Pauta", location: "Sala 2" });
    expect(who(reopened?.participants ?? [])).toEqual(who(edited.participants));
    expect(reopened?.rsvp).toEqual(
      expect.arrayContaining([
        { ...me, status: "accepted" },
        { type: "person", id: bia.id, status: "accepted" },
        { type: "person", id: caio.id, status: "needs_action" },
      ]),
    );
    expect(invited).toContain("calendar.invited");

    // Removing someone drops them; sending the same list twice names nobody twice.
    const again = await updateCalendarEvent(deps(), f.owner.id, f.org.id, event.id, {
      participants: [me, { type: "person", id: caio.id }, { type: "person", id: caio.id }],
    });
    expect(who(again.participants)).toEqual(who([me, { type: "person", id: caio.id }]));
    // Whoever made the event stays in it, even from a list that leaves them out.
    const without = await updateCalendarEvent(deps(), f.owner.id, f.org.id, event.id, { participants: [] });
    expect(who(without.participants)).toEqual(who([me]));
  });

  test("someone removed and added again is invited again; saving the same list invites nobody", async () => {
    f = await setup();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const event = await createCalendarEvent(deps(), f.owner.id, f.org.id, {
      title: "Planejamento",
      start: "2026-10-20T13:00:00Z",
      end: "2026-10-20T14:00:00Z",
      participants: [],
    });
    const me = { type: "person" as const, id: f.owner.id };
    const withBia = [me, { type: "person" as const, id: bia.id }];
    const invites = async () =>
      (await f.db.select().from(schema.outbox))
        .filter((j) => j.kind === "email.send")
        .map((j) => j.payload as { key: string; to: string[]; template: { kind: string } })
        .filter((p) => p.template.kind === "calendar_invite" && p.to.includes(bia.email))
        .map((p) => p.key);
    const edit = (patch: Parameters<typeof updateCalendarEvent>[4]) =>
      updateCalendarEvent(deps(), f.owner.id, f.org.id, event.id, patch);

    await edit({ participants: withBia });
    expect(await invites()).toHaveLength(1);
    await edit({ participants: [me] });
    await edit({ participants: withBia });
    const keys = await invites();
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
    // Saving again with nobody new, or changing only the title, invites nobody.
    await edit({ participants: withBia });
    await edit({ title: "Planejamento da sprint", participants: withBia });
    expect(await invites()).toEqual(keys);
  });

  test("only the event's editors change who takes part, and only with members of the workspace", async () => {
    f = await setup();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const event = await createCalendarEvent(deps(), f.owner.id, f.org.id, {
      title: "Planejamento",
      start: "2026-10-20T13:00:00Z",
      end: "2026-10-20T14:00:00Z",
      participants: [],
    });
    await expect(
      updateCalendarEvent(deps(), bia.id, f.org.id, event.id, { participants: [{ type: "person", id: bia.id }] }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      updateCalendarEvent(deps(), f.owner.id, f.org.id, event.id, {
        participants: [{ type: "person", id: "someone-else" }],
      }),
    ).rejects.toThrow("Every participant must be in the organization");
    expect(who((await range())[0]?.participants ?? [])).toEqual([`person:${f.owner.id}`]);
  });

  test("a series: only this one, or every occurrence, edited ones included", async () => {
    f = await setup();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const caio = await addMember(f.db, f.org.id, "member", "caio");
    const created = await series();
    const me = { type: "person" as const, id: f.owner.id };
    const [first, second] = await range();
    await updateCalendarEvent(deps(), f.owner.id, f.org.id, created.id, {
      scope: "this",
      occurrenceStart: second?.occurrenceStart ?? "",
      participants: [me, { type: "person", id: bia.id }],
    });
    let list = await range();
    expect(who(list[1]?.participants ?? [])).toEqual(who([me, { type: "person", id: bia.id }]));
    expect(who(list[0]?.participants ?? [])).toEqual(who([me]));

    await updateCalendarEvent(deps(), f.owner.id, f.org.id, created.id, {
      scope: "all",
      occurrenceStart: first?.occurrenceStart ?? "",
      participants: [me, { type: "person", id: caio.id }],
    });
    list = await range();
    expect(list).toHaveLength(8);
    // Caio joins every occurrence; the one edited alone keeps Bia, who was added only there.
    expect(list.every((e) => e.participants.some((p) => p.id === caio.id))).toBe(true);
    expect(who(list[1]?.participants ?? [])).toEqual(
      who([me, { type: "person", id: bia.id }, { type: "person", id: caio.id }]),
    );
    expect(who(list[0]?.participants ?? [])).toEqual(who([me, { type: "person", id: caio.id }]));
  });

  test("a series: this and the following ones, edited ones after the split included, earlier ones untouched", async () => {
    f = await setup();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const caio = await addMember(f.db, f.org.id, "member", "caio");
    const dani = await addMember(f.db, f.org.id, "member", "dani");
    const created = await createCalendarEvent(deps(), f.owner.id, f.org.id, {
      title: "Sync",
      start: "2026-10-12T13:00:00Z",
      end: "2026-10-12T13:30:00Z",
      timezone: SP,
      rule: { freq: "weekly", interval: 2, byWeekday: ["MO", "WE"], until: "2026-11-25" },
      participants: [{ type: "person", id: bia.id }],
    });
    const me = { type: "person" as const, id: f.owner.id };
    const person = (id: string) => ({ type: "person" as const, id });
    const before = await range();
    expect(before).toHaveLength(8);
    // One occurrence after the split point was edited alone, and Dani was added only there.
    await updateCalendarEvent(deps(), f.owner.id, f.org.id, created.id, {
      scope: "this",
      occurrenceStart: before[5]?.occurrenceStart ?? "",
      title: "Sync (remarcado)",
      participants: [me, person(bia.id), person(dani.id)],
    });
    // From the third occurrence on: Bia leaves, Caio joins.
    const next = await updateCalendarEvent(deps(), f.owner.id, f.org.id, created.id, {
      scope: "following",
      occurrenceStart: before[2]?.occurrenceStart ?? "",
      participants: [me, person(caio.id)],
    });
    expect(next.id).not.toBe(created.id);
    expect(who(next.participants)).toEqual(who([me, person(caio.id)]));
    const list = await range();
    expect(list).toHaveLength(8);
    // Earlier occurrences keep the old series' list.
    for (const e of list.slice(0, 2)) {
      expect(e.seriesId).toBe(created.id);
      expect(who(e.participants)).toEqual(who([me, person(bia.id)]));
    }
    // The new series has the new list; the occurrence edited alone moves with it and takes the change, keeping Dani.
    for (const e of list.slice(2)) expect(e.seriesId).toBe(next.id);
    const edited = list.find((e) => e.title === "Sync (remarcado)");
    expect(who(edited?.participants ?? [])).toEqual(who([me, person(caio.id), person(dani.id)]));
    for (const e of list.slice(2).filter((e) => e !== edited)) {
      expect(who(e.participants)).toEqual(who([me, person(caio.id)]));
    }
  });
});
