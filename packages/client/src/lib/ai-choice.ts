import { compareInOrder } from "@agenteschat/providers/plans";
import type { TFunction } from "i18next";
import type {
  AccountUseReason,
  AgentBrainInput,
  AgentSetup,
  AiHub,
  AiHubAccount,
  AiHubKey,
  BrainEffortSetting,
  BrainKind,
  BrainOption,
  BrainScope,
  Model,
  ModelTier,
} from "../api/types";
import { ACCOUNT_KINDS, accountTitle, orderAccounts, shownLabel } from "./ai-accounts";
import { type EffortLevel, effortLevelsFor } from "./brain-advanced";
import { type ModelRow, modelRows } from "./brain-picker";
import { firstName } from "./format";
import { isPlanId, planOf } from "./plans";
import { AUTO, isAuto } from "./providers";

/*
 * The one "account + model + effort" choice (web and phone): which AI a target thinks with, built from "Contas de IA"
 * (`AiHub`) for every picker, so the rows, their order and why one can't be used are worked out once.
 */

/** What is being chosen for. */
export type AiChoiceTarget =
  | { kind: "agent"; agentId: string }
  /** Lodi: the viewer's own AI (`mine`, "A do workspace" first) or the workspace's (admins). */
  | { kind: "lodi"; agentId: string; scope: BrainScope }
  /** An agent still being created: the choice is the caller's to apply once it exists. */
  | { kind: "newAgent" }
  | { kind: "mission"; missionId: string }
  /** "Usar em outros agentes": one setup on several agents. */
  | { kind: "agents"; agentIds: readonly string[] }
  /** "Automático" on a provider's key: the model of one tier. */
  | { kind: "autoTier"; provider: string; tier: ModelTier };

/** A choice: what to think with, its model and effort. */
export interface AiChoice {
  brain: BrainKind;
  /** A plan's account; null: the computer's own sign-in. */
  account?: string | null;
  /** The API's key; null: the workspace's default. */
  key?: string | null;
  /**
   * The key an agent's calls take now with no `key` picked (`AgentBrain.keyId`: its own, else its provider's, which
   * may be no default): the row shown chosen. Never saved.
   */
  usesKey?: string;
  /** Where a plan thinks (its account's computer). */
  machineId?: string | null;
  /** null: the brain's default. */
  model?: string | null;
  effort?: BrainEffortSetting | null;
}

/** The picker's sections, in order: Lodi's "A do workspace", the viewer's accounts, others' accounts, API keys. */
export type AiChoiceGroup = "workspace" | "yours" | "others" | "keys";
export const AI_CHOICE_GROUPS: readonly AiChoiceGroup[] = ["workspace", "yours", "others", "keys"];

/** One option of the "Conta" select. */
export interface AiChoiceRow {
  /** Stable: the account's id (its first login's), `key:` and the key's id, a brain kind (a mission), or `workspace`. */
  key: string;
  type: "plan" | "key" | "brain" | "workspace";
  group: AiChoiceGroup;
  brain: BrainKind;
  account?: AiHubAccount;
  /** An account's row: the ids of its logins, whichever of them a choice names. */
  logins?: readonly string[];
  /** A key's row: the key. "A do workspace": the workspace's default key, which it thinks with. */
  apiKey?: AiHubKey;
  /** Picking it works; else it shows dimmed with `reason`. */
  usable: boolean;
  reason?: AccountUseReason | "one_agent";
  /**
   * The viewer's own, signed in for another agent alone: picking it signs in first. `again`: to that login, which then
   * thinks for all of their agents; `more`: once more, a login beside that one (where signing in to it again would sign
   * its agent out first, or still be for one agent).
   */
  signIn?: "again" | "more";
  selected: boolean;
}

export interface AiChoiceContext {
  target: AiChoiceTarget;
  viewerId: string;
  current: AiChoice | null;
  /** Only the accounts on this computer (an agent's: a plan thinks where its account is signed in). */
  machineId?: string | null;
  /** The accounts that may think for the target as the server says (an agent's "Quem pensa", `usable`). */
  usable?: ReadonlySet<string>;
  /** A mission's brains (it picks a brain and a model, never an account). */
  brains?: readonly BrainOption[];
}

const kindRank = (kind: string) => {
  const i = (ACCOUNT_KINDS as readonly string[]).indexOf(kind);
  return i < 0 ? ACCOUNT_KINDS.length : i;
};

/**
 * Every account's logins (`sameAs`), by maker, then in the one order of use with `viewerId`'s own first: the order of
 * the picker's rows and of "Contas de IA".
 */
export function hubAccountsInOrder<A extends AiHubAccount>(accounts: readonly A[], viewerId: string): A[][] {
  const inOrder = compareInOrder(viewerId);
  const first = (logins: readonly A[]) => logins[0] as A;
  return orderAccounts(accounts).sort(
    (x, y) => kindRank(first(x).kind) - kindRank(first(y).kind) || inOrder(first(x), first(y)),
  );
}

/**
 * Whether a choice on the API stands for this key: the one picked, else the one its calls take now (`usesKey`), else
 * the workspace's default.
 */
export const keyChosen = (c: AiChoice, k: AiHubKey): boolean =>
  c.key ? c.key === k.id : c.usesKey ? c.usesKey === k.id : k.isDefault;

/** The target thinks with keys too: not Lodi's own AI (its "A do workspace" is the workspace's key). */
const takesKeys = (t: AiChoiceTarget) => t.kind !== "mission" && !(t.kind === "lodi" && t.scope === "mine");

/** Why an account can't think for the target, or null when it can. */
function blocked(a: AiHubAccount, ctx: AiChoiceContext): AccountUseReason | null {
  if (a.status !== "active") return "signed_out";
  if (a.hold) return "held";
  if (ctx.usable) return ctx.usable.has(a.id) ? null : (a.rights.useReason ?? "not_allowed");
  if (ctx.target.kind === "lodi" && ctx.target.scope === "workspace")
    return a.permissions.use.mode === "everyone" ? null : (a.rights.useReason ?? "not_allowed");
  return a.rights.canUse ? null : (a.rights.useReason ?? "not_allowed");
}

/**
 * The login of one account that thinks for `agentId`: its own, else one signed in for all agents, else one no agent has
 * yet.
 */
export function loginFor<A extends Pick<AiHubAccount, "status" | "shared" | "usedBy" | "usedByIds">>(
  logins: readonly A[],
  agentId: string,
): A | undefined {
  const live = logins.filter((l) => l.status === "active");
  return (
    logins.find((l) => l.usedByIds?.includes(agentId)) ??
    live.find((l) => l.shared === true) ??
    live.find((l) => l.usedBy.length === 0) ??
    live[0] ??
    logins[0]
  );
}

/** A login made for one agent that can't think for the target: another agent has it, or the target is several. */
function oneAgentOnly(a: AiHubAccount, target: AiChoiceTarget): boolean {
  if (a.shared === true || a.usedBy.length === 0) return false;
  if (target.kind === "agents" && target.agentIds.length > 1) return true;
  const ids = target.kind === "agents" ? target.agentIds : "agentId" in target ? [target.agentId] : [];
  return a.usedByIds?.some((id) => !ids.includes(id)) === true;
}

/**
 * The rows of the "Conta" select for a target, in the picker's order: Lodi's "A do workspace" first, then the viewer's
 * own accounts, others' accounts, then the API keys. Accounts by maker, then in the order of use (`compareInOrder`, the
 * viewer's own first); the logins of one account (`sameAs`) are one row. Accounts the target can't think with stay,
 * dimmed, with why. `autoTier`: that provider's keys only.
 */
export function aiChoiceRows(hub: AiHub | null | undefined, ctx: AiChoiceContext): AiChoiceRow[] {
  const { target, current } = ctx;
  const rows: AiChoiceRow[] = [];
  if (target.kind === "mission") {
    for (const o of ctx.brains ?? []) {
      rows.push({
        key: o.kind,
        type: "brain",
        group: o.kind === "model" ? "keys" : "yours",
        brain: o.kind,
        usable: o.available,
        selected: current?.brain === o.kind,
      });
    }
    return rows;
  }
  if (target.kind === "lodi" && target.scope === "mine") {
    // "A do workspace" thinks with the workspace's default key: the row names it.
    const defaultKey = hub?.keys.find((k) => k.isDefault);
    rows.push({
      key: "workspace",
      type: "workspace",
      group: "workspace",
      brain: "model",
      ...(defaultKey ? { apiKey: defaultKey } : {}),
      usable: true,
      selected: !current || current.brain === "model",
    });
  }
  if (target.kind !== "autoTier" && hub) {
    const accounts = hub.accounts.filter((a) => !ctx.machineId || a.machineId === ctx.machineId);
    const firsts = hubAccountsInOrder(accounts, ctx.viewerId).map((logins) => ({
      logins,
      first:
        // Several agents: the login that thinks for all, whichever one of them has now.
        (target.kind === "agents" ? undefined : logins.find((l) => l.id === current?.account)) ??
        (loginFor(logins, "agentId" in target ? target.agentId : "") as AiHubAccount),
    }));
    for (const { logins, first } of firsts) {
      const alone = oneAgentOnly(first, target);
      // Someone else's only they can sign in to again. For several agents, one more sign-in only where it is for all.
      const signIn = first.againShares ? "again" : target.kind === "agents" && !first.moreShares ? null : "more";
      const why = blocked(first, ctx) ?? (alone && !(first.mine && signIn) ? "one_agent" : null);
      rows.push({
        key: first.id,
        type: "plan",
        group: first.mine ? "yours" : "others",
        brain: first.kind,
        account: first,
        logins: logins.map((l) => l.id),
        usable: why === null,
        ...(why ? { reason: why } : alone && signIn ? { signIn } : {}),
        selected: !!current?.account && logins.some((l) => l.id === current.account),
      });
    }
  }
  // A plan through its computer's own sign-in (no account row): the choice in use stays a row of its own.
  const own = (target.kind === "agent" || target.kind === "lodi") && current && current.brain !== "model";
  if (own && !current.account && !rows.some((r) => r.selected))
    rows.unshift({
      key: `own:${current.brain}`,
      type: "brain",
      group: "yours",
      brain: current.brain,
      usable: true,
      selected: true,
    });
  if (takesKeys(target) && hub) {
    const keys = target.kind === "autoTier" ? hub.keys.filter((k) => k.provider === target.provider) : hub.keys;
    for (const k of keys) {
      rows.push({
        key: `key:${k.id}`,
        type: "key",
        group: "keys",
        brain: "model",
        apiKey: k,
        usable: true,
        selected: current?.brain === "model" && keyChosen(current, k),
      });
    }
  }
  return AI_CHOICE_GROUPS.flatMap((g) => rows.filter((r) => r.group === g));
}

/**
 * The "Modelo" select for a row: a plan's models from its computer's brain options (`options`, Automático first), an
 * API key's from the catalog for its provider (its endpoint's own for a workspace endpoint), the chosen one checked.
 */
export function aiChoiceModels(
  t: TFunction,
  row: AiChoiceRow,
  ctx: { current: AiChoice | null; options: readonly BrainOption[]; models: readonly Model[] },
): ModelRow[] {
  if (row.type === "workspace") return [];
  const same = ctx.current?.brain === row.brain && (row.type !== "plan" || row.selected);
  if (row.type === "key") {
    const k = row.apiKey;
    const chosen = same ? (ctx.current?.model ?? AUTO) : AUTO;
    const list = ctx.models.filter((m) =>
      k?.endpoint ? m.endpoint?.credentialId === k.id : m.provider === k?.provider && m.pick !== false,
    );
    return [
      { value: AUTO, label: t("brain.auto.label"), sub: t("brain.auto.hint"), checked: isAuto(chosen) },
      ...list.map((m) => ({ value: m.id, label: m.label, checked: m.id === chosen })),
    ];
  }
  return modelRows(
    t,
    {
      brain: row.brain,
      effectiveModel: same ? (ctx.current?.model ?? null) : null,
      options: [...ctx.options],
      account: row.account?.id ?? null,
      accounts: row.account ? [row.account] : [],
    },
    planOf(row.account?.provider ?? undefined),
  );
}

/**
 * The "Esforço" select for a row: the levels its model takes (`effortLevelsOf`), `model` as the choice stores it (null:
 * the brain's default, an alias resolved through `options`); none for Lodi's "A do workspace".
 */
export const aiChoiceEfforts = (
  row: AiChoiceRow,
  model: string | null | undefined,
  options: readonly BrainOption[],
): readonly EffortLevel[] => (row.type === "workspace" ? [] : effortLevelsFor(row.brain, model, options));

/** The choice a row makes, keeping the model and effort when the brain stays. */
export function aiChoiceOf(row: AiChoiceRow, current: AiChoice | null): AiChoice {
  // Lodi's "A do workspace": the workspace's own AI, nothing of the person's to carry.
  if (row.type === "workspace") return { brain: "model" };
  const keep = current?.brain === row.brain;
  const rest = keep
    ? { model: current?.model ?? null, effort: current?.effort ?? null }
    : { model: null, effort: null };
  if (row.type === "plan" && row.account)
    return { brain: row.brain, account: row.account.id, machineId: row.account.machineId, ...rest };
  if (row.type === "key")
    return { brain: "model", key: row.apiKey?.isDefault ? null : (row.apiKey?.id ?? null), ...rest };
  return { brain: row.brain, ...rest };
}

/** What an agent's or Lodi's "Quem pensa" saves for a choice (`PUT …/agents/{id}/brain`). */
export function aiChoiceBrainInput(choice: AiChoice, scope?: BrainScope): AgentBrainInput {
  return {
    ...(scope ? { scope } : {}),
    brain: choice.brain,
    ...(choice.brain !== "model" ? { account: choice.account ?? null } : {}),
    ...(choice.model !== undefined ? { model: choice.model } : {}),
    ...(choice.effort !== undefined ? { effort: choice.effort } : {}),
  };
}

/** Whose plan a pick is, when it asks first in a line under the select: someone else's, whose use counts there. */
export function aiChoiceAsks(row: AiChoiceRow): { owner: string } | null {
  const a = row.type === "plan" ? row.account : undefined;
  return a && !a.mine && a.ownerName ? { owner: firstName(a.ownerName) } : null;
}

/** The setup "Usar em outros agentes" applies for a choice (`POST …/agent-setup`). */
export function aiChoiceSetup(choice: AiChoice): AgentSetup {
  return {
    brain: choice.brain,
    model: choice.model ?? null,
    ...(choice.brain === "model"
      ? { key: choice.key ?? null }
      : { machineId: choice.machineId ?? null, account: choice.account ?? null }),
    ...(choice.effort !== undefined ? { effort: choice.effort } : {}),
  };
}

/**
 * An account's name where its plan shows beside it ("Trabalho", then "Max · de João"): someone else's and a key
 * account by their name alone, the viewer's own as every app titles it (`accountTitle`).
 */
export const accountShortName = (
  t: TFunction,
  a: Pick<AiHubAccount, "label" | "plan" | "email" | "mine" | "named" | "keyHint" | "provider">,
) => (!a.mine || a.keyHint != null || isPlanId(a.provider) ? shownLabel(a) : accountTitle(t, a));

/** Why a row is dimmed, in words: its owner, or the one agent it thinks for, by name. */
export function reasonText(t: TFunction, { reason, account: a }: Pick<AiChoiceRow, "reason" | "account">): string {
  const names = { owner: firstName(a?.ownerName ?? ""), agent: a?.usedBy[0] ?? "" };
  if (reason === "one_agent" && a?.againShares && !a.mine) return t("aiAccounts.useReason.one_agentUntil", names);
  return reason ? t(`aiAccounts.useReason.${reason}`, names) : "";
}
