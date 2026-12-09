import { and, eq, gte, inArray, schema, sql } from "@agenteschat/db";
import { z } from "zod";
import { recordAudit } from "../audit";
import { sha256 } from "../crypto";
import { TooManyError, ValidationError } from "../errors";
import { notifyAppCreated } from "../notification-producers";
import type { AppPrincipal } from "./grants";
import type { AppsToolDeps } from "./tools";

const { auditLog } = schema;

/**
 * What every tool that changes something shares (ADR 0119 addenda of 2026-11-02 and 2026-12-08): its limits, its
 * idempotency keys and its audit rows. Nothing here reads a value from `tools.ts` at load time: the area files load
 * while `tools.ts` is still loading.
 */

/** Creations and changes from `manage` tools, per person and workspace, across their apps. */
const MANAGE_LIMITS = [
  { limit: 30, windowMs: 60_000 },
  { limit: 300, windowMs: 86_400_000 },
];
/** Messages and conversation acts (`write` tools), per person and workspace, beyond the connection's own. */
export const SEND_LIMITS = [
  { limit: 20, windowMs: 60_000 },
  { limit: 500, windowMs: 86_400_000 },
];
/** How long an idempotency key keeps answering with what it did. */
const KEY_MS = 7 * 86_400_000;

/**
 * An id in a tool's input: a uuid's shape, by a short pattern (zod's own adds 200 characters to each field of
 * `tools/list`); the engine finds nothing for one that only looks like a uuid.
 */
export const ID = z.string().regex(/^[0-9a-fA-F-]{36}$/);
/** The same key on the same connection acts once within 7 days (`once`, `madeWith`). */
export const KEY = z.string().min(1).max(64).optional();
/** Results per page; 25 when left out. */
export const LIMIT = z.number().int().min(1).max(50).optional();
export const CURSOR = z.string().max(200).optional().describe("next_cursor of the previous page");
export const AGENT_REF = z.string().min(1).max(64).describe("Agent id or handle");

/** Two names are the same one, whatever their case and outer spaces. */
export const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The kinds `app_created` tells the person about (`apps.created.*` in every language). */
export type CreatedKind = "agent" | "skill" | "routine" | "memory" | "channel";

/** What a change did: the audit's target and summary, and what the tool answers. */
export interface Done {
  target: { type: string; id: string };
  /** What the tool answers. A repeat with the same key answers its `summarize`d ids and outcomes again. */
  result: Record<string, unknown>;
  /** A secret of ours, answered this once (`shown_once`) and kept nowhere on our side. */
  secret?: string;
  /** Answered with the result but never stored, and null on a repeat: a webhook address works as a key. */
  unkept?: Record<string, unknown>;
  changed?: string[];
  /** The audit action, when neither `apps.created` nor `apps.updated` says it (`apps.message_sent`). */
  action?: "apps.message_sent";
  /** Something new the person is told about in their inbox. */
  created?: { kind: CreatedKind; id: string; name: string };
}

/** Refused unless each named field is set: `fields` maps a name to its value. */
export function need(action: string, fields: Record<string, unknown>) {
  const missing = Object.entries(fields)
    .filter(([, v]) => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0))
    .map(([k]) => k);
  if (missing.length > 0) throw new ValidationError(`${action} needs ${missing.join(", ")}.`);
}

/**
 * The result an idempotency key keeps, in an audit row that people with `view_audit` read: ids and outcomes only
 * (numbers, booleans, null and ids), never text. A name, a topic, a thread title or a vote belongs to whoever may see
 * the thing itself, and audit rows aren't hidden by what their reader may see.
 */
const summarize = (out: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(out).filter(
      ([k, v]) =>
        v === null ||
        typeof v === "number" ||
        typeof v === "boolean" ||
        (typeof v === "string" && /^id$|_id$|[a-z]Id$/.test(k) && v.length <= 64),
    ),
  );

export function appWrites(deps: AppsToolDeps, p: AppPrincipal) {
  const limit = async (bucket: "manage" | "send", rules: typeof SEND_LIMITS, message: string) => {
    for (const [i, rule] of rules.entries()) {
      const r = await deps.rateLimiter.consume(`mcp:${bucket}:${i}:${p.userId}:${p.orgId}`, rule);
      if (!r.allowed) throw new TooManyError(message);
    }
  };

  const keyed = (key: string, ...where: ReturnType<typeof eq>[]) =>
    deps.db
      .select({ id: auditLog.targetId, details: auditLog.details })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.orgId, p.orgId),
          gte(auditLog.createdAt, new Date(Date.now() - KEY_MS)),
          sql`${auditLog.details}->>'grantId' = ${p.grantId}`,
          sql`${auditLog.details}->>'key' = ${key}`,
          ...where,
        ),
      )
      .limit(1);

  const audit = (done: Done, op: string, key: string | undefined, call: string | undefined) =>
    recordAudit(deps.db, {
      orgId: p.orgId,
      actor: { type: "person", id: p.userId },
      action: done.action ?? (done.created ? "apps.created" : "apps.updated"),
      target: done.target,
      details: {
        grantId: p.grantId,
        client: p.app.name,
        op,
        ...(done.created ? { name: done.created.name } : {}),
        ...(done.changed ? { changed: done.changed } : {}),
        ...(key ? { key, ...(call ? { call } : {}) } : {}),
        result: summarize(done.result),
        ...(done.secret !== undefined ? { secretShown: true } : {}),
        ...(done.unkept ? { unkept: Object.keys(done.unkept) } : {}),
      },
    });

  const tell = (kind: CreatedKind, id: string) =>
    notifyAppCreated(
      { db: deps.db, pubsub: deps.pubsub },
      { orgId: p.orgId, userId: p.userId, grantId: p.grantId, app: p.app.name, kind, id },
    ).catch((error) => deps.report?.(error, { tool: "notify", orgId: p.orgId }));

  return {
    /** Creations and changes through `manage` tools. */
    allow: () => limit("manage", MANAGE_LIMITS, "Too many items created from apps."),
    /** Messages and acts through `write` tools, counted with `send_to_agent`'s. */
    allowSend: () => limit("send", SEND_LIMITS, "Too many messages sent from apps."),

    /** What this connection already made with `key`: its id. */
    madeWith: async (key: string | undefined, kind: CreatedKind) => {
      if (!key) return null;
      // ponytail: two calls with one key at the same moment can both create; a unique row per key if that shows up.
      const [row] = await keyed(key, eq(auditLog.action, "apps.created"), eq(auditLog.targetType, kind));
      return row?.id ?? null;
    },

    /** Audited as the person through the app, and told to them in their inbox (never undoes the creation). */
    made: async (kind: CreatedKind, id: string, name: string, key: string | undefined) => {
      await recordAudit(deps.db, {
        orgId: p.orgId,
        actor: { type: "person", id: p.userId },
        action: "apps.created",
        target: { type: kind, id },
        details: { grantId: p.grantId, client: p.app.name, name, ...(key ? { key } : {}) },
      });
      await tell(kind, id);
    },

    /**
     * `run` once per key on this connection within 7 days, audited as the person through the app: a repeat answers
     * the first call's ids and outcomes with `repeated: true`, and `secret: null` where the first showed one. With
     * `args`, the same key on a different call is refused rather than answered with the first call's result.
     */
    once: async (
      op: string,
      key: string | undefined,
      run: () => Promise<Done>,
      args?: Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      // A pasted secret stays out of the fingerprint: a hash of a short secret can be guessed back.
      const call = args && sha256(JSON.stringify(args, (k, v) => (k === "secret" ? undefined : v))).slice(0, 16);
      if (key) {
        const [row] = await keyed(
          key,
          inArray(auditLog.action, ["apps.created", "apps.updated", "apps.message_sent"]),
          sql`${auditLog.details}->>'op' = ${op}`,
        );
        if (row) {
          const d = row.details as {
            result?: Record<string, unknown>;
            secretShown?: boolean;
            unkept?: string[];
            call?: string;
          };
          if (call && d.call && d.call !== call)
            throw new ValidationError(
              "This idempotency_key was used for another call in the last 7 days. Use a new key.",
            );
          return {
            ...d.result,
            repeated: true,
            ...(d.secretShown ? { secret: null } : {}),
            ...Object.fromEntries((d.unkept ?? []).map((k) => [k, null])),
          };
        }
      }
      const done = await run();
      await audit(done, op, key, call);
      if (done.created) await tell(done.created.kind, done.created.id);
      return {
        ...done.result,
        ...done.unkept,
        ...(done.secret !== undefined ? { secret: done.secret, shown_once: true } : {}),
      };
    },
  };
}

export type AppWrites = ReturnType<typeof appWrites>;
