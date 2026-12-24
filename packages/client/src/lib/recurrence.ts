import { BUSINESS_DAYS, type RecurrenceRule, type Weekday, weekdayOfYmd } from "@agenteschat/ui/recurrence";
import type { TFunction } from "i18next";
import type { ApiRule } from "../api/types";
import { dateFormat, formatWallTime, joinNames, keepWhole, ordinalText, toYmd } from "./format";
import { cronRule } from "./routine-view";
import { timezoneName } from "./routines";

const POSITIONED = /^([+-]?\d+)?(MO|TU|WE|TH|FR|SA|SU)$/;

/**
 * The days of the year a yearly rule names. One day is the rule's start (the next one from there), which the form shows
 * and changes. Several, or one whose years count from another year's start, stay named.
 */
function yearDays(r: ApiRule, start: string): Pick<RecurrenceRule, "start" | "byMonth" | "byMonthDay"> {
  if (r.freq !== "yearly" || !(r.byMonth?.length || r.byMonthDay?.length)) return { start };
  const [y = 0, m = 1, d = 1] = start.split("-").map(Number);
  const byMonth = r.byMonth?.length ? r.byMonth : [m];
  const byMonthDay = r.byMonthDay?.length ? r.byMonthDay : [d];
  const [month = 1, ...months] = byMonth;
  const [day = 1, ...days] = byMonthDay;
  // Eight years on: February 29 skips a century's year.
  for (let year = y; !months.length && !days.length && year <= y + 8; year++) {
    const on = toYmd(new Date(year, month - 1, day));
    if (Number(on.slice(8)) !== day || on < start) continue;
    if (year === y || !r.start || (r.interval ?? 1) === 1) return { start: on };
    break;
  }
  return { start, byMonth, byMonthDay };
}

/** The rule the API sends (positions like "2TU" in `byWeekday`) as the form's. */
export function fromApiRule(r: ApiRule, fallbackStart: string): RecurrenceRule {
  let bySetPos = r.bySetPos ?? undefined;
  const byWeekday = (r.byWeekday ?? []).flatMap((w) => {
    const m = POSITIONED.exec(w);
    if (!m) return [];
    if (m[1]) bySetPos = Number(m[1]);
    return [m[2] as Weekday];
  });
  return {
    freq: r.freq,
    interval: Math.max(1, r.interval ?? 1),
    ...(byWeekday.length ? { byWeekday } : {}),
    ...(r.byMonthDay?.length && r.freq !== "yearly" ? { byMonthDay: r.byMonthDay } : {}),
    ...(bySetPos ? { bySetPos } : {}),
    times: r.times?.length ? r.times : ["09:00"],
    timezone: r.timezone,
    ...yearDays(r, r.start ?? fallbackStart),
    until: r.until ?? null,
    count: r.count ?? null,
  };
}

/** The form's rule as the API takes it (what is sent, never a phrase). */
export function toApiRule(rule: RecurrenceRule): ApiRule {
  const base: ApiRule = {
    freq: rule.freq,
    interval: rule.interval,
    times: rule.times,
    timezone: rule.timezone,
    start: rule.start,
    until: rule.until ?? null,
    count: rule.count ?? null,
  };
  if (rule.freq === "monthly" && rule.bySetPos && rule.byWeekday?.length === 1)
    return { ...base, byWeekday: [`${rule.bySetPos}${rule.byWeekday[0]}`] };
  if (rule.freq === "yearly") {
    if (rule.byMonth?.length) return { ...base, byMonth: rule.byMonth, byMonthDay: rule.byMonthDay };
    const [, m, d] = rule.start.split("-").map(Number);
    return { ...base, byMonth: [m ?? 1], byMonthDay: [d ?? 1] };
  }
  return {
    ...base,
    ...(rule.byWeekday?.length ? { byWeekday: rule.byWeekday } : {}),
    ...(rule.byMonthDay?.length ? { byMonthDay: rule.byMonthDay } : {}),
    ...(rule.bySetPos ? { bySetPos: rule.bySetPos } : {}),
  };
}

/** A one-off's moment as a rule ("Uma vez", that day and time in its zone). */
export function onceRule(at: string, timezone: string): RecurrenceRule {
  const parts = dateFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(at));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  return {
    freq: "once",
    interval: 1,
    times: [`${get("hour")}:${get("minute")}`],
    timezone,
    start: `${get("year")}-${get("month")}-${get("day")}`,
  };
}

export const isBusiness = (days: Weekday[] | undefined) =>
  Boolean(days && days.length === 5 && BUSINESS_DAYS.every((d) => days.includes(d)));

/** "15 de outubro". */
export const dayMonth = (locale: string, ymd: string) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return dateFormat(locale, { day: "numeric", month: "long" }).format(new Date(y ?? 2000, (m ?? 1) - 1, d ?? 1));
};

/** The days a yearly rule runs on: "15 de outubro", "1 de janeiro e 1 de julho". */
export function yearlyDates(t: TFunction, locale: string, rule: RecurrenceRule): string {
  if (!rule.byMonth?.length) return dayMonth(locale, rule.start);
  const dates = rule.byMonth.flatMap((m) => {
    const last = new Date(2024, m, 0).getDate();
    return (rule.byMonthDay ?? []).map((d) => (d < 0 ? last + 1 + d : d)).flatMap((d) => (d <= last ? [[m, d]] : []));
  });
  return joinNames(
    dates.map(([m, d]) => dayMonth(locale, `2024-${m}-${d}`)),
    t,
  );
}

/** "31/12" (with the year when it isn't this one). */
const shortDate = (locale: string, ymd: string, now = new Date()) => {
  const [y, m, d] = ymd.split("-").map(Number);
  const date = new Date(y ?? 2000, (m ?? 1) - 1, d ?? 1);
  return dateFormat(locale, {
    day: "2-digit",
    month: "2-digit",
    ...(date.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
  }).format(date);
};

const WEEKDAY_KEYS = { MO: "mon", TU: "tue", WE: "wed", TH: "thu", FR: "fri", SA: "sat", SU: "sun" } as const;

/** A clock reading kept together, even next to the Adjust button on a narrow phone. */
const clockOf = (locale: string, hhmm: string) => keepWhole(formatWallTime(locale, hhmm));

/** "seg, ter e qua". */
const dayNames = (t: TFunction, list: Weekday[]) =>
  joinNames(
    list.map((d) => t(`recurrence.wd.${d}.abbr`)),
    t,
  );

function cadence(t: TFunction, locale: string, rule: RecurrenceRule, now: Date): string {
  const clock = (hhmm: string) => clockOf(locale, hhmm);
  const n = Math.max(1, rule.interval || 1);
  const days = (list: Weekday[]) => dayNames(t, list);
  let head: string;
  switch (rule.freq) {
    case "once":
      head = t("recurrence.s.once", { date: shortDate(locale, rule.start, now) });
      break;
    case "hourly":
      head = [t("recurrence.s.hourly", { count: n }), ...(rule.byWeekday?.length ? [days(rule.byWeekday)] : [])].join(
        ", ",
      );
      break;
    case "daily":
      head = isBusiness(rule.byWeekday)
        ? t("recurrence.s.businessDays")
        : rule.byWeekday?.length
          ? days(rule.byWeekday)
          : t("recurrence.s.daily", { count: n });
      break;
    case "weekly": {
      const on = rule.byWeekday?.length ? rule.byWeekday : [weekdayOfYmd(rule.start)];
      // For a single slot use the same natural sentence as the weekly card, including the gender of each day.
      if (n === 1 && on.length === 1 && on[0] && rule.times.length === 1 && rule.times[0])
        return t(`teamWeek.every.${WEEKDAY_KEYS[on[0]]}`, { time: clock(rule.times[0]) });
      head = `${t("recurrence.s.weekly", { count: n })}, ${days(on)}`;
      break;
    }
    case "monthly": {
      const every = t("recurrence.s.monthly", { count: n });
      if (rule.bySetPos && rule.byWeekday?.length) {
        head =
          isBusiness(rule.byWeekday) && rule.bySetPos === -1
            ? t("recurrence.s.lastBusiness", { every })
            : t("recurrence.s.nth", {
                every,
                nth:
                  rule.bySetPos === -1 ? t("recurrence.last") : ordinalText(t, locale, "recurrence.nth", rule.bySetPos),
                weekday: t(`recurrence.wd.${rule.byWeekday[0] as Weekday}.long`),
              });
      } else {
        const list = rule.byMonthDay?.length ? rule.byMonthDay : [Number(rule.start.slice(8, 10))];
        const names = list.map((d) => (d === -1 ? t("recurrence.last") : String(d)));
        head =
          list.length > 1
            ? t("recurrence.s.monthDays", { every, days: joinNames(names, t) })
            : list[0] === -1
              ? t("recurrence.s.lastDay", { every })
              : t("recurrence.s.monthDay", { every, day: list[0] });
      }
      break;
    }
    case "yearly":
      head = t("recurrence.s.yearly", { count: n, date: yearlyDates(t, locale, rule) });
      break;
  }
  const times = [...rule.times].sort();
  const parts = [head];
  if (rule.freq === "hourly") parts.push(t("recurrence.s.from", { time: clock(times[0] ?? "00:00") }));
  else if (times.length) parts.push(t("recurrence.s.at", { times: joinNames(times.map(clock), t) }));
  return parts.join(", ");
}

/** "A cada 2 semanas, seg e qua, às 09:00 (horário de Brasília), até 31/12". */
export function ruleSentence(
  t: TFunction,
  locale: string,
  rule: RecurrenceRule,
  now = new Date(),
  /** Leave the zone out (the list says it only when it isn't mine). */
  withZone = true,
): string {
  let out = cadence(t, locale, rule, now);
  if (withZone) out += ` (${timezoneName(rule.timezone, locale)})`;
  if (rule.until) out += `, ${t("recurrence.s.until", { date: shortDate(locale, rule.until, now) })}`;
  else if (rule.count) out += `, ${t("recurrence.s.count", { count: rule.count })}`;
  return out;
}

/**
 * A cron no rule holds, in words: "A cada 15 minutos, 09:00 às 18:45", "A cada hora, nos minutos 15 e 45, seg e qua".
 * Null when these words can't say it.
 */
function cronWords(t: TFunction, locale: string, cron: string): string | null {
  const [mi = "", h = "", ...day] = cron.trim().split(/\s+/);
  const stepped = /^(?:\*|(\d+))\/(\d+)$/.exec(mi === "*" ? "*/1" : mi);
  const step = Number(stepped?.[2] ?? 0);
  const start = Number(stepped?.[1] ?? 0);
  // Its minutes of the hour: every one of a list, the first and the last of a step.
  const minutes = step
    ? [start, start + Math.floor((59 - start) / step) * step]
    : /^\d+(,\d+)*$/.test(mi)
      ? mi
          .split(",")
          .map(Number)
          .sort((a, b) => a - b)
      : [];
  const [, first, last, hourStep] = /^(?:\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(h) ?? ["", "?"];
  const every = Number(hourStep ?? 1);
  // Its days, read as an hourly cron's: none for days of the month or months.
  const on = cronRule(["0", "*", ...day].join(" "), "");
  if (!on || !minutes.length || (step && every > 1) || (first && !last && !hourStep)) return null;
  // A step that doesn't divide the hour or the day, or that runs once in it, isn't "every N" across its end.
  if (step && (60 % step || start >= step)) return null;
  if (hourStep && !last && 24 % every) return null;
  if (!step && first && Number(first) + every > Number(last ?? 23)) return null;
  const clock = (hour: number, minute = 0) => clockOf(locale, `${hour}:${minute}`);
  const from = first && clock(Number(first), minutes[0]);
  const parts = [step ? t("recurrence.s.minutely", { count: step }) : t("recurrence.s.hourly", { count: every })];
  if (!step && minutes.length > 1)
    parts.push(t("recurrence.s.minutes", { minutes: joinNames(minutes.map(String), t) }));
  if (on.byWeekday?.length) parts.push(dayNames(t, on.byWeekday as Weekday[]));
  if (from && last) {
    const to = Number(last) - ((Number(last) - Number(first)) % every);
    parts.push(t("calendar.timeRange", { from, to: clock(to, minutes.at(-1)) }));
  } else if (from) parts.push(t("recurrence.s.from", { time: from }));
  return parts.join(", ");
}

/**
 * When a routine runs, in the reader's words: its rule's sentence, else its cron's. A cron no words fit stays as typed,
 * between backticks (drawn as code). Never the server's `description`, which is English, for the model.
 */
export function scheduleSentence(
  t: TFunction,
  locale: string,
  schedule: { rule?: ApiRule | null; cron: string; timezone: string },
  now = new Date(),
  withZone = true,
): string {
  const { cron, timezone } = schedule;
  const rule = schedule.rule ?? cronRule(cron, timezone);
  if (rule) return ruleSentence(t, locale, fromApiRule(rule, toYmd(now)), now, withZone);
  const words = cronWords(t, locale, cron) ?? `\`${cron}\``;
  return withZone ? `${words} (${timezoneName(timezone, locale)})` : words;
}
