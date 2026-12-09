import type { Credential, MachineAccount } from "@agenteschat/client";
import { keys, useAddCredential, useAiStatus, useApi, useModels } from "@agenteschat/client";
import { accountTitle } from "@agenteschat/client/lib/ai-accounts";
import { CUSTOM_PROVIDER } from "@agenteschat/client/lib/endpoints";
import { errorText, keyRefusal } from "@agenteschat/client/lib/errors";
import {
  aiStateOf,
  connectsPlanFor,
  gateDims,
  type PlanChoice,
  planLabel,
  planOffSystem,
  planTitle,
} from "@agenteschat/client/lib/no-ai";
import { can } from "@agenteschat/client/lib/permissions";
import { keyThinks, providerGuess, providerLabel } from "@agenteschat/client/lib/providers";
import {
  isRightHand,
  type SavedKey,
  savedKeyLine,
  sceneTeam,
  settleSavedKey,
} from "@agenteschat/client/lib/right-hand";
import { Button, DialogFooter, SettingNote } from "@agenteschat/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  type KeyDraft,
  KeyPanel,
  KeyUntested,
  PlanWithoutAgent,
  useGatesWithoutAgent,
} from "@/components/ai/ConnectAiSteps";
import { EndpointForm } from "@/components/ai/EndpointForm";
import { PlanHold, usePlanHold } from "@/components/ai/plan-hold";
import { ConnectChoices } from "@/components/arrival/ConnectChoices";
import { useDawn } from "@/components/arrival/TeamScene";
import { useOrg } from "@/components/org-context";
import { ProviderKeySelect } from "@/components/ProviderKey";
import { useDirectory } from "@/hooks/useDirectory";
import { useToast } from "@/lib/toast";
import { BandDialog } from "./BandDialog";

/**
 * "Add account" (Settings › AI accounts): one more AI account in three screens, in the same narrow dialog under the sky
 * as Connect an AI. Pick the maker, sign in (always a new sign-in, never "sign in again" to one already there), done.
 * An API key is one of the choices and is saved here too, with the same steps as Connect's: the whole flow stays in
 * this one dialog.
 * Opened once every agent of the person's thinks (else Connect an AI, which gives the account to them): done, the
 * agents move on to it at a limit (the order of use). "Add another" goes straight back to the sign-in, so N accounts
 * of one maker take one sign-in and one paste each.
 */
export function AddAccountDialog({
  start,
  provider,
  poll,
  onClose,
  onPairComputer,
}: {
  /**
   * The maker already picked (Connect an AI's "Add another"): it opens on its sign-in; `key` (an agent's card asking
   * for the workspace's key) on the API key.
   */
  start?: PlanChoice | "key";
  /** With `start` "key": the provider to pick. */
  provider?: string;
  poll: number | false;
  onClose: () => void;
  /** Connect a computer, over this dialog; none on the onboarding. */
  onPairComputer?: () => void;
}) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const qc = useQueryClient();
  const hold = usePlanHold();
  const status = useAiStatus(org.id, true, poll);
  const gates = useGatesWithoutAgent(org.id, true, poll);
  const [choice, setChoice] = useState<PlanChoice | null>(start && start !== "key" ? start : null);
  // "API key": its own screen here, never Connect's dialog.
  const [keyOn, setKeyOn] = useState(start === "key");
  const [keyDone, setKeyDone] = useState<Credential | null>(null);
  // Each "Add another" is a new sign-in from its first step.
  const [round, setRound] = useState(0);
  const [added, setAdded] = useState<MachineAccount | null>(null);
  const [footAt, setFootAt] = useState<HTMLElement | null>(null);
  const day = useDawn(added !== null || keyDone !== null);
  const mine = dir.agents.filter((a) => connectsPlanFor(a, me.user.id));
  const asleep = (id: string) => (aiStateOf(status.data, id) ?? "no_ai") === "no_ai";
  const done = (account: MachineAccount) => {
    for (const key of [keys.aiAccounts(org.id), keys.planUsage(org.id), keys.brainMachines(org.id)])
      void qc.invalidateQueries({ queryKey: key });
    setAdded(account);
  };

  const another = () => {
    setAdded(null);
    setRound((n) => n + 1);
  };
  const toKey = () => {
    setChoice(null);
    setKeyOn(true);
  };
  // A saved key stays on its screen, the field giving way to what it came to, as in Connect.
  const screen = keyOn ? "steps" : added ? "done" : choice ? "steps" : "pick";
  const title = keyOn
    ? t("connectAi.title.api_key")
    : added
      ? t("aiAccounts.addFlow.done", { label: accountTitle(t, added) })
      : choice
        ? planTitle(t, choice)
        : t("aiAccounts.addFlow.title");
  const cast = sceneTeam(
    mine,
    mine.find((a) => isRightHand(a)),
  );
  const awake = added !== null || keyDone !== null || (mine.length > 0 && mine.every((a) => !asleep(a.id)));
  const back = keyOn
    ? keyDone
      ? undefined
      : () => setKeyOn(false)
    : choice && !added && start === undefined
      ? () => setChoice(null)
      : undefined;
  return (
    <BandDialog
      title={title}
      screen={`${keyOn ? "key:" : ""}${screen}:${round}`}
      depth={screen}
      onClose={onClose}
      {...(back ? { onBack: back } : {})}
      scene={{
        agents: cast,
        lead: mine.find((a) => isRightHand(a))?.id,
        awake,
        day,
        more: mine.length - cast.length,
        ...(keyOn
          ? { mark: "key" as const, trail: keyDone ? ("done" as const) : ("walk" as const) }
          : choice
            ? { mark: choice, trail: added ? ("done" as const) : ("walk" as const) }
            : {}),
      }}
      actsRef={screen === "steps" && !keyOn ? setFootAt : undefined}
      footer={
        keyOn
          ? keyDone && (
              <DialogFooter>
                <Button variant="primary" onClick={onClose}>
                  {t("connectAi.done")}
                </Button>
              </DialogFooter>
            )
          : added && (
              <DialogFooter>
                <Button onClick={another}>
                  {t("aiAccounts.addFlow.another", { brand: planLabel(t, choice ?? "claude") })}
                </Button>
                <Button variant="primary" onClick={onClose}>
                  {t("connectAi.done")}
                </Button>
              </DialogFooter>
            )
      }
    >
      {hold ? (
        <PlanHold hold={hold} />
      ) : keyOn ? (
        <KeyStep provider={provider} onSaved={setKeyDone} />
      ) : added ? (
        <SettingNote icon="check" live>
          {t("aiHub.order.sub")}
        </SettingNote>
      ) : choice ? (
        <PlanWithoutAgent
          key={`${choice}:${round}`}
          choice={choice}
          gates={gates}
          mayAddKey={can(org, "manage_credentials")}
          onKey={toKey}
          {...(onPairComputer ? { onComputer: onPairComputer } : {})}
          onDone={done}
          plain
          actionsAt={footAt}
        />
      ) : (
        <ConnectChoices
          mayAddKey={can(org, "manage_credentials")}
          dims={(c) => gateDims(gates.at(c).gate)}
          offSystem={(c) => planOffSystem(t, gates.at(c).gate)}
          onPick={(next) => (next === "key" ? toKey() : setChoice(next))}
        />
      )}
    </BandDialog>
  );
}

/**
 * The API key's screen: the maker, its steps and the key, saved here. With no one agent to put it on, it thinks for the
 * agents without an AI of their own, or becomes the workspace's default where the default can't think (`settleSavedKey`,
 * as in Connect); otherwise the line says who still thinks with the other one and offers to use this one for all.
 */
function KeyStep({ provider, onSaved }: { provider?: string; onSaved: (key: Credential) => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const models = useModels();
  const add = useAddCredential(org.id, true);
  const [draft, setDraft] = useState<KeyDraft>(() => ({ provider: providerGuess(undefined, provider), apiKey: "" }));
  const [refused, setRefused] = useState<ReturnType<typeof keyRefusal>>(null);
  const [saved, setSaved] = useState<{ key: Credential; outcome: SavedKey }>();
  const [makingDefault, setMakingDefault] = useState(false);
  const settle = async (key: Credential) => {
    try {
      const outcome = await settleSavedKey(api, org.id, key, undefined, models.data?.models ?? []);
      setSaved({ key, outcome });
      if (outcome.kind === "made") void qc.invalidateQueries({ queryKey: keys.settings(org.id) });
    } catch (error) {
      toast.show(errorText(t, error), "error");
    }
    void qc.invalidateQueries({ queryKey: keys.aiStatus(org.id) });
    onSaved(key);
  };
  const forAll = async (key: Credential) => {
    setMakingDefault(true);
    try {
      await api.agents.makeDefaultCredential(org.id, key.id);
      setSaved({ key, outcome: { kind: "all" } });
      void qc.invalidateQueries({ queryKey: keys.settings(org.id) });
      void qc.invalidateQueries({ queryKey: keys.aiStatus(org.id) });
    } catch (error) {
      toast.show(errorText(t, error), "error");
    } finally {
      setMakingDefault(false);
    }
  };
  const save = () => {
    if (draft.provider === CUSTOM_PROVIDER) return;
    setRefused(null);
    add.mutate(
      { provider: draft.provider, label: providerLabel(draft.provider), apiKey: draft.apiKey.trim() },
      {
        onError: (error) => {
          const refusal = keyRefusal(t, error);
          setRefused(refusal);
          if (!refusal) toast.show(errorText(t, error), "error");
        },
        onSuccess: (key) => void settle(key),
      },
    );
  };
  const savedNote = saved ? (
    keyThinks(saved.key) ? (
      <SettingNote
        icon="check"
        live
        action={
          saved.outcome.kind === "other" && (
            <Button loading={makingDefault} disabled={makingDefault} onClick={() => void forAll(saved.key)}>
              {t("connectAi.key.useForAll")}
            </Button>
          )
        }
      >
        {saved.key.reused && `${t("settings.keyResaved")} `}
        {saved.key.check === "unchecked"
          ? t("connectAi.key.savedUnchecked", { provider: saved.key.label })
          : savedKeyLine(t, saved.outcome, saved.key)}
      </SettingNote>
    ) : (
      <KeyUntested cred={saved.key} onTested={(key) => setSaved({ ...saved, key })} />
    )
  ) : undefined;
  return (
    <div className="arrival-main__steps">
      {!saved && (
        <ProviderKeySelect
          value={draft.provider}
          disabled={add.isPending}
          onChange={(provider) => setDraft((d) => ({ ...d, provider }))}
        />
      )}
      <KeyPanel
        draft={draft}
        onDraft={setDraft}
        saved={saved !== undefined}
        savedNote={savedNote}
        refused={refused}
        saving={add.isPending}
        onSave={save}
        endpoint={<EndpointForm orgId={org.id} onDone={(key) => void settle(key)} />}
      />
    </div>
  );
}
