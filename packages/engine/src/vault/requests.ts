/**
 * "Save to the Vault" on a secret request's card (ADR 0144): after the person sent an agent a site's password or a
 * variable (ADR 0027, end to end to the computer), their browser sends the same value here once more to keep it. The
 * delivered box never comes here: the server sees the value only on this call, and only to seal it.
 *
 * A site's password becomes a login for that site, a variable a key with its name. A file and a one-time code are
 * never kept. Saving the same login (same scope, website and username) or the same key name again replaces its value.
 */
import { vaultRule, vaultRuleMatches } from "@agenteschat/adapters";
import { and, type Database, eq, schema, sql } from "@agenteschat/db";
import { recordAudit } from "../audit";
import { UUID } from "../authority";
import { ConflictError, NotFoundError, ValidationError } from "../errors";
import { publishVaultChanged } from "../events";
import {
  closedNow,
  loadForRequester,
  publishSecret,
  type SecretRequestRow,
  type SecretRequestView,
  secretLabelOf,
  secretRequestView,
  settleWithVaultItem,
} from "../secrets";
import { grantedScopeKeys, isAllowed, toolAccess, VAULT_LIST_TOOL, VAULT_READ_SCOPE } from "../tools/scopes";
import { cleanAccess, effectiveColumns, type ItemRow, runAccess, vaultPersonOfRun, viewerManages } from "./access";
import {
  assertRoom,
  cleanScope,
  cleanSecret,
  cleanText,
  cleanWebsite,
  keyHintOf,
  keyWithName,
  sameLogin,
  teamNeedsPermission,
  vaultViewer,
} from "./items";
import { sealItemValue } from "./seal";
import { type SecretToVaultInput, VAULT_LIMITS, type VaultDeps, type VaultItem, vaultNow } from "./service";
import { recordPersonUse } from "./uses";
import { connectionOf, hasValue, itemView, loadVault } from "./views";

const { secretRequests, vaultItems, vaultUses } = schema;

/** What a request asks for, as the Vault could have it: a site's login (of `username`, when known) or a key by name. */
type Asked = Pick<
  SecretRequestRow,
  "orgId" | "agentId" | "runId" | "requestedForUserId" | "name" | "site" | "username"
>;

function answers(item: ItemRow, asked: Asked): boolean {
  if (item.missing || !hasValue(item)) return false;
  if (!asked.site) return item.kind === "key" && item.keyName === asked.name;
  if (item.kind !== "login" || !item.website) return false;
  const rule = vaultRule(item.website, item.match === "site" ? "site" : "exact");
  if (!rule || !vaultRuleMatches(rule, asked.site)) return false;
  return !asked.username || !item.username || asked.username.toLowerCase() === item.username.toLowerCase();
}

/**
 * The Vault's items that answer a request: `shared`, the agent may already use them for this person; `offered`, it may
 * once this person, who manages them, shares them with it. Neither for an agent without the Vault's tools, or a run
 * the Vault doesn't count as this person's.
 */
async function savedFor(db: Database, asked: Asked) {
  const granted = await grantedScopeKeys(db, asked.orgId, asked.agentId);
  const none = { shared: [], offered: [] };
  if (!isAllowed(toolAccess(granted, { name: VAULT_LIST_TOOL, scope: VAULT_READ_SCOPE }))) return none;
  const person = await vaultPersonOfRun(db, asked);
  if (!person.personId || person.personId !== asked.requestedForUserId) return none;
  const viewer = { userId: person.personId, roleIds: person.roleIds, manages: person.manages };
  const state = await loadVault(db, asked.orgId);
  const shared: ItemRow[] = [];
  const offered: { item: ItemRow; access: ReturnType<typeof effectiveColumns> }[] = [];
  for (const item of state.items) {
    if (!answers(item, asked)) continue;
    const now = effectiveColumns(item, connectionOf(state, item));
    const access = { ...now, agentIds: [...now.agentIds, asked.agentId] };
    if (runAccess(item.ownerUserId, now, person, asked.agentId) === "use") shared.push(item);
    else if (
      viewerManages(item.ownerUserId, viewer) &&
      runAccess(item.ownerUserId, access, person, asked.agentId) === "use"
    )
      offered.push({ item, access });
  }
  return { shared, offered };
}

/**
 * The item already shared with the agent that its request would ask for again, when this run hasn't used it: a refused
 * one is asked for on the card.
 */
export async function unusedSharedItem(db: Database, asked: Asked): Promise<ItemRow | null> {
  const { shared } = await savedFor(db, asked);
  if (shared.length === 0) return null;
  const used = await db
    .select({ itemId: vaultUses.itemId })
    .from(vaultUses)
    .where(and(eq(vaultUses.orgId, asked.orgId), eq(vaultUses.runId, asked.runId)));
  const ids = new Set(used.map((u) => u.itemId));
  return shared.find((item) => !ids.has(item.id)) ?? null;
}

/** Most saved items one card offers. */
const MAX_OFFERED = 4;

/** A saved item the card offers to share: what its owner knows it by, never its value. */
export interface SecretRequestSaved {
  id: string;
  title: string;
  username: string | null;
}

const offerable = (row: SecretRequestRow) => !row.codeDigits && row.targetKind !== "file";

/** What the person asked already keeps in the Vault that answers the request, for them to share in one press. */
export async function savedForSecretRequest(
  db: Database,
  userId: string,
  orgId: string,
  requestId: string,
): Promise<SecretRequestSaved[]> {
  const row = await loadForRequester(db, userId, orgId, requestId);
  if (secretRequestView(row).status !== "pending" || !offerable(row)) return [];
  const { offered } = await savedFor(db, row);
  return offered.slice(0, MAX_OFFERED).map(({ item }) => ({ id: item.id, title: item.title, username: item.username }));
}

/**
 * The card's one press: the saved item is shared with the agent that asked (the Vault's own rules go on deciding each
 * use), and the request is answered with it. No value is read or sent.
 */
export async function shareSavedWithRequest(
  deps: Pick<VaultDeps, "db" | "pubsub" | "now">,
  userId: string,
  orgId: string,
  requestId: string,
  itemId: string,
): Promise<SecretRequestView> {
  const { db } = deps;
  const row = await loadForRequester(db, userId, orgId, requestId);
  if (secretRequestView(row).status !== "pending") throw await closedNow(db, row);
  const found = offerable(row) ? (await savedFor(db, row)).offered.find((o) => o.item.id === itemId) : undefined;
  if (!found) throw new NotFoundError("Not found", "vault.not_found");
  const { item, access } = found;
  const settled = await db.transaction(async (tx) => {
    const done = await settleWithVaultItem(tx, row, item.id);
    if (!done) return null;
    await tx
      .update(vaultItems)
      .set({
        // Only the agent is added, on the row as it is now: two cards answered at once each add theirs, and a change
        // of audience made meanwhile stays. An item on its connection's access takes that access as its own first.
        ...(item.accessFromConnection
          ? {
              audienceEveryone: access.audienceEveryone,
              audienceRoleIds: access.audienceRoleIds,
              audienceUserIds: access.audienceUserIds,
              allAgents: access.allAgents,
              agentIds: access.agentIds,
              accessFromConnection: false,
            }
          : {
              agentIds: sql`array_append(array_remove(${vaultItems.agentIds}, ${row.agentId}::uuid), ${row.agentId}::uuid)`,
            }),
        updatedAt: deps.now?.() ?? new Date(),
      })
      .where(and(eq(vaultItems.orgId, orgId), eq(vaultItems.id, item.id)));
    await recordPersonUse(tx, { orgId, itemId: item.id, userId, action: "edit" });
    await recordAudit(tx, {
      orgId,
      actor: { type: "person", id: userId },
      action: "vault.item_changed",
      target: { type: "vault_item", id: item.id },
      details: {
        kind: item.kind,
        title: item.title,
        scope: item.ownerUserId ? "personal" : "team",
        fields: ["access"],
        requestId,
      },
    });
    return done;
  });
  if (!settled) throw await closedNow(db, row);
  await publishSecret(deps, settled, "secret.updated");
  await publishVaultChanged(deps.pubsub, orgId);
  return secretRequestView(settled);
}

const notSavable = (why: string) => new ValidationError(why, "vault.request_not_savable");

type SavedFields = Pick<typeof vaultItems.$inferInsert, "title" | "description" | "website" | "username" | "keyName">;

export async function saveSecretRequestToVault(
  deps: VaultDeps,
  userId: string,
  orgId: string,
  requestId: string,
  input: SecretToVaultInput,
): Promise<VaultItem> {
  const { db } = deps;
  if (!UUID.test(requestId)) throw new NotFoundError("Not found", "vault.not_found");
  const viewer = await vaultViewer(db, userId, orgId);
  const [request] = await db
    .select()
    .from(secretRequests)
    .where(and(eq(secretRequests.orgId, orgId), eq(secretRequests.id, requestId)));
  if (!request) throw new NotFoundError("Not found", "vault.not_found");
  // Someone else's request reads as no request at all.
  if (request.requestedForUserId !== userId) throw new NotFoundError("Not found", "vault.not_found");
  if (request.status !== "delivered") throw new ConflictError("Send it first", "vault.request_not_delivered");
  if (request.codeDigits !== null) throw notSavable("A one-time code isn't kept");
  if (request.targetKind === "file") throw notSavable("A file isn't kept in the Vault");

  const scope = cleanScope(input.scope);
  if (scope === "team" && !viewer.manages) throw teamNeedsPermission();
  const ownerUserId = scope === "personal" ? userId : null;
  const access = await cleanAccess(db, orgId, scope, {
    everyone: scope === "team",
    roleIds: [],
    userIds: [],
    allAgents: input.allAgents === true,
    agentIds: input.agentIds ?? [],
  });

  // A site's password delivered as a variable to an older computer still names its site.
  const login = request.targetKind === "site" || request.site !== null;
  let fields: SavedFields;
  let value: string;
  let existing: typeof vaultItems.$inferSelect | undefined;
  if (login) {
    let website: string;
    try {
      website = cleanWebsite(request.site);
    } catch {
      throw notSavable("This request has no HTTPS site to keep it for");
    }
    // The person's choice when the card sent one ("" = no username, a suggestion they cleared), else the agent's.
    const chosen = input.username !== undefined ? input.username : (request.typedUsername ?? request.username);
    const username = cleanText(chosen, VAULT_LIMITS.username, "username") || null;
    value = cleanSecret(input.value, "login");
    existing = await sameLogin(db, orgId, ownerUserId, website, username);
    fields = { title: new URL(website).host, description: "", website, username, keyName: null };
  } else {
    value = cleanSecret(input.value, "key");
    existing = await keyWithName(db, orgId, ownerUserId, request.name);
    fields = {
      title: secretLabelOf(request).slice(0, VAULT_LIMITS.title),
      description: request.purpose.trim().slice(0, VAULT_LIMITS.description),
      website: null,
      username: null,
      keyName: request.name,
    };
  }
  const kind = login ? "login" : "key";
  const keyHint = kind === "key" ? keyHintOf(value) : null;
  const now = vaultNow(deps);

  if (existing) {
    const item = existing;
    const sealed = await sealItemValue(deps, item, item.secretVersion + 1, value);
    // The agents picked on the card join the ones it already had: the agent that asked can use it now.
    const agentIds = [...new Set([...item.agentIds, ...access.agentIds])];
    const row = await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(vaultItems)
        .set({
          ...sealed,
          previousSecrets: [],
          ...(kind === "key" ? { keyHint } : {}),
          allAgents: item.allAgents || access.allAgents,
          agentIds,
          updatedAt: now,
        })
        .where(and(eq(vaultItems.id, item.id), eq(vaultItems.secretVersion, item.secretVersion)))
        .returning();
      if (!updated) throw new ConflictError("It changed meanwhile. Try again.", "vault.changed_meanwhile");
      await recordPersonUse(tx, { orgId, itemId: item.id, userId, action: "edit" });
      await recordAudit(tx, {
        orgId,
        actor: { type: "person", id: userId },
        action: "vault.item_changed",
        target: { type: "vault_item", id: item.id },
        details: { kind, title: updated.title, scope, fields: ["secret"], requestId },
      });
      return updated;
    });
    await publishVaultChanged(deps.pubsub, orgId);
    return itemView(deps, row, undefined, viewer);
  }

  await assertRoom(db, orgId);
  const id = Bun.randomUUIDv7();
  const sealed = await sealItemValue(deps, { orgId, id, ownerUserId }, 1, value);
  const row = await db.transaction(async (tx) => {
    const [created] = await tx
      .insert(vaultItems)
      .values({
        id,
        orgId,
        kind,
        ownerUserId,
        ...fields,
        match: kind === "login" ? "site" : "exact",
        keyHint,
        ...sealed,
        ...access,
        createdByUserId: userId,
      })
      .returning();
    if (!created) throw new Error("vault item insert returned nothing");
    await recordPersonUse(tx, { orgId, itemId: id, userId, action: "create" });
    await recordAudit(tx, {
      orgId,
      actor: { type: "person", id: userId },
      action: "vault.item_created",
      target: { type: "vault_item", id },
      details: { kind, title: created.title, scope, requestId },
    });
    return created;
  });
  await publishVaultChanged(deps.pubsub, orgId);
  return itemView(deps, row, undefined, viewer);
}
