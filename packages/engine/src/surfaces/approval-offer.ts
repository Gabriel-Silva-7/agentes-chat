import { SECRET_NAME } from "@agenteschat/adapters";
import { and, type Database, eq, isNull, schema } from "@agenteschat/db";
import { serverText } from "@agenteschat/i18n";
import type { AppLocale } from "@agenteschat/i18n/locale";
import { toolPrefixOfConnection } from "../connectors/connections";
import { exposedToolName } from "../connectors/mcp";
import { DELETE_BRANCHES_TOOL } from "../git/branches";
import { parseRepoRef } from "../git/hosts/refs";
import { parseMailDetail } from "../mail/preview";
import { isEmailAddress, normalizeAddress } from "../mail/text";
import { SANDBOX_SCOPE } from "../sandbox-scope";
import { VAULT_WRITE_SCOPE } from "../tools/scopes";
import { vaultViewer, visibleItem } from "../vault/items";
import { VAULT_DELETE_TOOL } from "../vault/tools";

/**
 * The few approvals the outside chat surface shows with buttons (ADR 0226), and the text the person decides on. A
 * request is told by its exact tool and the kind of connection it belongs to, and each text is written here from the
 * arguments that decide what happens. Nothing reads arguments in general: no such reader can tell a value that says
 * what will happen from an id that only points at it. Whatever a writer below doesn't know leaves the request to the
 * app.
 */

/** The most characters of that text: what a chat app shows whole above two buttons. */
export const SURFACE_APPROVAL_MAX = 900;

type Approval = typeof schema.approvals.$inferSelect;
type Params = Record<string, unknown>;

interface Offer {
  /** What it does and the service it does it on: a key of `surface.approval`, as a label below is (or a whole key). */
  title: string;
  /** One line each. An undefined value has no line, and one that isn't text leaves the request to the app. */
  fields: [label: string, value: unknown][];
  /** The one value that may take several lines. Always last, under its label: nothing it says can pass for a field. */
  text?: { label: string; value: unknown; vars?: Record<string, string> };
}

/** Controls (a line break among them), direction marks, and characters that take no room or show as a blank. */
const HIDDEN = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u;
/** Longer than code's own indentation: what follows could sit out of sight. */
const LONG_SPACES = /[^\S\n]{17,}/;
/** More than one blank line in a row, whatever spaces they hold. */
const BLANK_LINES = /(?:[^\S\n]*\n){3,}/;

function readable(value: unknown, lines = false): value is string {
  if (typeof value !== "string" || value.length > SURFACE_APPROVAL_MAX) return false;
  if (HIDDEN.test(lines ? value.replaceAll("\n", "") : value) || LONG_SPACES.test(value)) return false;
  return !BLANK_LINES.test(value);
}

function written(locale: AppLocale, offer: Offer): string | null {
  const say = (key: string, vars?: Record<string, string>) =>
    serverText(locale, key.includes(".") ? key : `surface.approval.${key}`, vars);
  const line = (label: string, value: string) => serverText(locale, "approval.valueLine", { label, value });
  const out = [say(offer.title)];
  for (const [label, value] of offer.fields) {
    if (value === undefined) continue;
    if (!readable(value)) return null;
    out.push(line(say(label), value.trim() || say("empty")));
  }
  if (offer.text) {
    const { label, value, vars } = offer.text;
    if (!readable(value, true) || !value.trim()) return null;
    out.push(line(say(label, vars), "").trimEnd(), value.trim());
  }
  const text = out.join("\n");
  return text.length > SURFACE_APPROVAL_MAX ? null : text;
}

/** `why`, which the computer's tools keep in their arguments, is the agent's reason: it changes nothing they do. */
const knows = (params: Params, names: string[]) => Object.keys(params).every((name) => names.includes(name));

/** A list whose every item passes `valid`, on one line. Undefined with nothing in it, null when one doesn't. */
function listed(value: unknown, valid: (item: string) => boolean): string | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && valid(item))) return null;
  return value.length > 0 ? value.join(", ") : undefined;
}

const secondsOf = (value: unknown) => (Number.isInteger(value) ? `${value} s` : value === undefined ? value : null);

/** The computer a call names. "auto" names none: which one it takes is only known once it runs. */
function computerOf(locale: AppLocale, value: unknown) {
  if (value === undefined) return serverText(locale, "surface.approval.ownComputer");
  return typeof value === "string" && value.trim() && value.trim().toLowerCase() !== "auto" ? value : null;
}

function codeOffer(locale: AppLocale, p: Params): Offer | null {
  if (!knows(p, ["language", "code", "timeout_seconds", "computer", "keys", "why"])) return null;
  if (p.language !== "python" && p.language !== "node" && p.language !== "bash") return null;
  return {
    title: "runCode",
    fields: [
      ["computer", computerOf(locale, p.computer)],
      ["timeLimit", secondsOf(p.timeout_seconds)],
      ["keys", listed(p.keys, (name) => SECRET_NAME.test(name))],
    ],
    text: { label: "code", value: p.code, vars: { language: p.language } },
  };
}

/** A command alone: the right hand starts no other kind of task (its seat on a computer holds no AI sign-in). */
function taskOffer(locale: AppLocale, p: Params): Offer | null {
  if (!knows(p, ["title", "command", "executor", "branch", "computer", "why"])) return null;
  if (p.executor !== undefined && p.executor !== "shell") return null;
  return {
    title: "startTask",
    fields: [
      ["name", p.title ?? null],
      ["computer", computerOf(locale, p.computer)],
      ["branch", p.branch],
    ],
    text: { label: "command", value: p.command },
  };
}

function mergeOffer(p: Params): Offer | null {
  if (!knows(p, ["owner", "repo", "pullNumber", "merge_method", "commit_title", "commit_message"])) return null;
  const { owner, repo, pullNumber } = p;
  const name = (v: unknown) => typeof v === "string" && /^[\w.-]+$/.test(v);
  if (!name(owner) || !name(repo) || !Number.isInteger(pullNumber)) return null;
  // Without one GitHub makes a merge commit.
  const method = p.merge_method ?? "merge";
  if (method !== "merge" && method !== "squash" && method !== "rebase") return null;
  return {
    title: "merge",
    fields: [
      ["pullRequest", `${owner}/${repo}#${pullNumber}`],
      ["method", method],
      ["commitTitle", p.commit_title],
      ["commitMessage", p.commit_message],
    ],
  };
}

function branchesOffer(p: Params): Offer | null {
  if (!knows(p, ["repo", "branches"]) || typeof p.repo !== "string") return null;
  const repo = parseRepoRef(p.repo);
  if (repo?.host !== "github" || !Array.isArray(p.branches) || p.branches.length === 0) return null;
  return {
    title: "deleteBranches",
    // A null, not an undefined: every item of the list gets its line or none does.
    fields: [["repository", repo.path], ...p.branches.map((b): [string, unknown] => ["branch", b ?? null])],
  };
}

/** A new email from a mailbox of the workspace. Its From is the one the stored preview holds, never guessed. */
function emailOffer(row: Approval): Offer | null {
  const p = row.params;
  if (!/^mail_.+_send$/.test(row.tool)) return null;
  if (!knows(p, ["to", "cc", "bcc", "subject", "body", "from"])) return null;
  const preview = parseMailDetail(row.detail);
  if (!preview || preview.original || !isEmailAddress(preview.from)) return null;
  const people = (v: unknown) => listed(v, (address) => isEmailAddress(normalizeAddress(address)));
  return {
    title: "sendEmail",
    fields: [
      ["approval.email.from", preview.from],
      ["approval.email.to", people(p.to) ?? null],
      ["approval.email.cc", people(p.cc)],
      ["approval.email.bcc", people(p.bcc)],
      ["approval.email.subject", p.subject ?? null],
    ],
    text: { label: "text", value: p.body },
  };
}

/**
 * The item by its name and what tells it from another of that name, as the person sees it in the Vault: one hidden
 * from them is not named to them here either.
 */
async function vaultOffer(db: Database, userId: string, row: Approval): Promise<Offer | null> {
  const { id } = row.params;
  if (!knows(row.params, ["id"]) || typeof id !== "string") return null;
  // A settled request is never shown again, and once approved its item is gone.
  if (row.status !== "pending") return { title: "deleteSecret", fields: [] };
  const { item } = await visibleItem(db, row.orgId, id.trim(), await vaultViewer(db, userId, row.orgId));
  const about = [item.keyName, item.website, item.username].filter(Boolean).join(", ");
  return { title: "deleteSecret", fields: [["name", about ? `${item.title} (${about})` : item.title]] };
}

async function offerOf(db: Database, userId: string, locale: AppLocale, row: Approval): Promise<Offer | null> {
  // Approved ahead, it runs later and by itself: when is part of what is decided, and the app shows it.
  if (row.runAt) return null;
  if (!row.connectionId) {
    if (row.tool === "run_code" && row.scope === SANDBOX_SCOPE) return codeOffer(locale, row.params);
    if (row.tool === "start_task" && row.scope === SANDBOX_SCOPE) return taskOffer(locale, row.params);
    if (row.tool === VAULT_DELETE_TOOL && row.scope === VAULT_WRITE_SCOPE) return vaultOffer(db, userId, row);
    return null;
  }
  const { connectorConnections, mailAccounts } = schema;
  const [connection] = await db
    .select()
    .from(connectorConnections)
    .where(
      and(
        eq(connectorConnections.orgId, row.orgId),
        eq(connectorConnections.id, row.connectionId),
        isNull(connectorConnections.revokedAt),
      ),
    );
  if (connection) {
    // A server connected by address names its own tools, and may name one as GitHub does.
    if (connection.connector !== "github") return null;
    if (row.tool === DELETE_BRANCHES_TOOL) return branchesOffer(row.params);
    const merge = exposedToolName(toolPrefixOfConnection(connection), "merge_pull_request");
    return row.tool === merge ? mergeOffer(row.params) : null;
  }
  const [mailbox] = await db
    .select({ id: mailAccounts.id })
    .from(mailAccounts)
    .where(
      and(eq(mailAccounts.orgId, row.orgId), eq(mailAccounts.id, row.connectionId), isNull(mailAccounts.revokedAt)),
    );
  return mailbox ? emailOffer(row) : null;
}

/**
 * What the person reads above the two buttons, in their language: all that approving `approvalId` does. Null when it
 * isn't one of the few requests listed here, or can't be read whole and plainly there. A failed read is a null too.
 */
export async function surfaceApprovalText(
  db: Database,
  userId: string,
  locale: AppLocale,
  approvalId: string,
): Promise<string | null> {
  try {
    const [row] = await db.select().from(schema.approvals).where(eq(schema.approvals.id, approvalId));
    const offer = row ? await offerOf(db, userId, locale, row) : null;
    return offer && written(locale, offer);
  } catch {
    return null;
  }
}
