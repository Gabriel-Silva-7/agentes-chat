import type { AiHubAccount } from "@agenteschat/client";
import { useAiChoice, useAiHub } from "@agenteschat/client";
import {
  type AiChoice,
  type AiChoiceRow,
  type AiChoiceTarget,
  aiChoiceAsks,
  aiChoiceOf,
  aiChoiceRows,
} from "@agenteschat/client/lib/ai-choice";
import { errorText } from "@agenteschat/client/lib/errors";
import { planOfAccount } from "@agenteschat/client/lib/no-ai";
import { isAuto } from "@agenteschat/client/lib/providers";
import { useIsFocused } from "expo-router";
import { type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import { Button, GroupedList, GroupedRow, ProviderLogo, Text, useToast } from "@/ui";
import { useMeId } from "../shared/hooks";
import { type PickOption, pickOne } from "../shared/PickerSheet";
import { EffortRow } from "./EffortRow";
import { choiceText, withModel } from "./hub";
import { openConnectAi } from "./NoAiCard";
import { Note } from "./parts";

/** An option the caller adds to the "Conta" list (the computer's own sign-in, Conectar uma IA). */
export interface ChoiceExtra {
  option: PickOption;
  /** It is what the target thinks with now: the field shows it. */
  selected?: boolean;
  /** Its models and efforts, when it has some (the computer's own sign-in: that CLI's). */
  row?: AiChoiceRow;
  onPick: () => void;
}

/** Back from the sign-in, how long its account may take to come back as one for all agents. */
const SIGNED_IN_WAIT_MS = 15_000;

const GROUP_NAMES = { workspace: null, yours: "yours", others: "others", keys: "keys" } as const;

/**
 * The one "Quem pensa" choice on the phone (the web's `<AiChoice>`): Conta, Modelo and Esforço one under the other,
 * each opening its list in the app's sheet (Conta and Modelo searchable, the one in use lit, no column of checks).
 * Accounts that can't think for the target stay listed, faint, with why. The same for an agent, Lodi (`scope`, "A do
 * workspace" first), a mission (no Esforço), several agents and a new agent: those two are the caller's (`value`,
 * `onChange`); the others save at once, said with Desfazer. Someone else's plan asks first, in one line under the list
 * with one button (`AskLine`); `ask` is a caller's own line there. An account signed in for another agent alone signs in
 * first (Connect an AI, on its plan's page), then it is the choice.
 */
export function AiChoiceFields({
  target,
  value,
  onChange,
  extras = [],
  onAccount,
  ask,
  disabled = false,
  lockAccount = false,
}: {
  target: AiChoiceTarget;
  /** A choice the caller keeps (several agents, a new agent): shown, and changed through `onChange`. */
  value?: AiChoice | null;
  onChange?: (choice: AiChoice) => void;
  extras?: readonly ChoiceExtra[];
  /** Saves a picked account itself (an agent's: a login lent to one agent asks first). */
  onAccount?: (row: AiChoiceRow) => void;
  /** A line under the list (an `onAccount` caller's own "asks first"). */
  ask?: ReactNode;
  disabled?: boolean;
  /** The account (a mission's brain after Start) stays; the model still changes. */
  lockAccount?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { orgId } = useOrg();
  const toast = useToast();
  const meId = useMeId();
  const state = useAiChoice(orgId, target);
  const { hub } = useAiHub(orgId);
  const controlled = onChange !== undefined;
  const current = controlled ? (value ?? null) : state.current;
  const rows = controlled ? aiChoiceRows(hub, { target, viewerId: meId ?? "", current }) : state.rows;
  const extraOn = extras.find((e) => e.selected);
  const selected = extraOn ? null : (rows.find((r) => r.selected) ?? null);
  const locked = disabled || !state.canEdit || state.saving;

  const [asking, setAsking] = useState<AiChoiceRow | null>(null);
  const agentId = target.kind === "agent" || target.kind === "lodi" ? target.agentId : "";
  const asks = asking ? aiChoiceAsks(asking) : null;
  const failed = (e: unknown) => toast({ title: errorText(t, e), icon: "x" });
  const apply = (choice: AiChoice) => {
    if (controlled) return onChange(choice);
    const before = state.current;
    setAsking(null);
    state.save(choice).then(() => {
      if (!before) return;
      toast({
        title: t("common.saved"),
        icon: "check",
        action: {
          label: t("agentPage.work.brain.v2.undo"),
          onPress: () =>
            void state
              .save(before)
              .then(() => toast({ title: t("agentPage.work.brain.v2.undone"), icon: "check" }), failed),
        },
      });
    }, failed);
  };

  // The account signing in for all agents on its own page: the choice once it comes back as one.
  const [signedIn, setSignedIn] = useState<string | null>(null);
  const opened = signedIn ? rows.find((r) => r.account?.id === signedIn && r.usable && !r.signIn) : undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the account that signed in can be picked
  useEffect(() => {
    if (!opened) return;
    setSignedIn(null);
    if (opened.selected) return;
    if (onAccount && !controlled) return onAccount(opened);
    apply(controlled ? aiChoiceOf(opened, current) : state.choose(opened));
  }, [opened?.key]);
  // Back without signing in: an account opened to all later, some other way, is no longer this pick.
  const focused = useIsFocused();
  useEffect(() => {
    if (!focused || !signedIn) return;
    const timer = setTimeout(() => setSignedIn(null), SIGNED_IN_WAIT_MS);
    return () => clearTimeout(timer);
  }, [focused, signedIn]);
  const signInFirst = (row: AiChoiceRow, a: AiHubAccount) => {
    const again = row.signIn === "again";
    if (again) setSignedIn(a.id);
    openConnectAi({
      plan: planOfAccount(a),
      ...(a.email ? { email: a.email } : {}),
      ...(again ? { again: a.id } : agentId ? { agentId } : { forNew: "1" }),
    });
  };

  const pickAccount = async () => {
    const options: PickOption[] = rows.map((r) => {
      const text = choiceText(t, r, i18n.language);
      const group = GROUP_NAMES[r.group];
      return {
        key: r.key,
        label: text.label,
        ...(text.sub ? { sub: text.sub } : {}),
        ...(text.value ? { value: text.value } : {}),
        keywords: text.keywords,
        ...(group ? { section: t(`mobile.aiHub.choice.${group}`) } : {}),
        ...(text.mark
          ? { leading: { kind: "node" as const, node: <ProviderLogo id={text.mark} size="sm" off={!r.usable} /> } }
          : {
              leading: {
                kind: "icon" as const,
                name: r.type === "workspace" ? ("members" as const) : ("key" as const),
              },
            }),
        disabled: !r.usable,
      };
    });
    const picked = await pickOne({
      title: t("mobile.aiHub.choice.account"),
      options: [...options, ...extras.map((e) => e.option)],
      value: extraOn?.option.key ?? selected?.key ?? null,
      search: true,
      lit: true,
    });
    if (picked === null) return;
    const extra = extras.find((e) => e.option.key === picked);
    if (extra) return extra.onPick();
    const row = rows.find((r) => r.key === picked);
    setSignedIn(null);
    if (row?.signIn && row.account) return signInFirst(row, row.account);
    if (!row || row.key === selected?.key) return setAsking(null);
    if (onAccount && row.type === "plan" && !controlled) return onAccount(row);
    if (!controlled && aiChoiceAsks(row)) return setAsking(row);
    // A choice the caller keeps carries its own model and effort over, not the target's saved one.
    apply(controlled ? aiChoiceOf(row, current) : state.choose(row));
  };

  // The computer's own sign-in has its CLI's models too.
  const active = selected ?? extraOn?.row ?? null;
  const models = active ? state.models(active, t) : [];
  // A choice the caller keeps names its model; with none (the brain's default) the list says which that is.
  const model = models.find((m) => (controlled && current?.model ? m.value === current.model : m.checked)) ?? models[0];
  const pickModel = async () => {
    if (!current) return;
    const picked = await pickOne({
      title: t("mobile.aiHub.choice.model"),
      options: models.map((m) => ({
        key: m.value,
        label: m.label,
        ...(m.sub ? { sub: m.sub } : {}),
        ...(m.maker ? { keywords: m.maker } : {}),
        ...(isAuto(m.value) ? { leading: { kind: "icon" as const, name: "sparkle" as const } } : {}),
      })),
      value: model?.value ?? null,
      search: models.length > 6,
      lit: true,
    });
    if (picked === null || picked === model?.value) return;
    apply(withModel(current, picked));
  };

  const autoModel = !model || isAuto(model.value);
  const efforts = active && target.kind !== "mission" ? state.efforts(active, autoModel ? null : model.value) : [];

  const account = selected ? choiceText(t, selected, i18n.language) : null;
  // Codex on a Windows computer without MXC: what its own sandbox holds there, behind Conta's ⓘ.
  const partial =
    active && state.sandboxPartial(active)
      ? { name: t("common.about", { label: t("mobile.aiHub.choice.account") }), text: t("brain.sandboxPartial") }
      : null;
  return (
    <>
      <GroupedList>
        <GroupedRow
          label={t("mobile.aiHub.choice.account")}
          value={extraOn?.option.label ?? account?.label ?? ""}
          {...(partial ? { hint: partial } : {})}
          {...(account?.mark ? { valueLeading: <ProviderLogo id={account.mark} size="xs" /> } : {})}
          menu={!lockAccount}
          disabled={locked || lockAccount || state.loading}
          onPress={() => void pickAccount()}
        />
        {/* While the accounts load, Modelo and Esforço hold their rows (read-only), so nothing under them jumps. */}
        {models.length > 0 || state.loading ? (
          <GroupedRow
            label={t("mobile.aiHub.choice.model")}
            value={model?.label ?? ""}
            menu
            disabled={locked || models.length === 0}
            onPress={() => void pickModel()}
          />
        ) : null}
        {/* Esforço stays under Modelo whatever the model takes, so switching models never moves what is under it. */}
        {target.kind !== "mission" && (models.length > 0 || efforts.length > 0 || state.loading) ? (
          <EffortRow
            value={current?.effort}
            onChange={(effort) => current && apply({ ...current, effort })}
            levels={efforts}
            kind={active?.brain}
            autoModel={autoModel}
            disabled={locked || !current}
          />
        ) : null}
      </GroupedList>
      {asking && asks ? (
        <AskLine
          icon="mail"
          text={t("connectAi.chat.told", { name: asks.owner })}
          action={t("agentPage.work.brain.v2.switchTo", { label: choiceText(t, asking, i18n.language).label })}
          disabled={locked}
          onPress={() => apply(state.choose(asking))}
        />
      ) : selected?.signIn && selected.account && !ask ? (
        // The choice opened on an account signed in for another agent alone: its way out, without opening the list.
        <AskLine
          icon="info"
          text={t("aiHub.choice.oneAgent", { agent: selected.account.usedBy[0] ?? "" })}
          action={t("aiAccounts.page.signInAgain")}
          disabled={locked}
          onPress={() => {
            if (selected.account) signInFirst(selected, selected.account);
          }}
        />
      ) : (
        ask
      )}
    </>
  );
}

/** A pick that asks first: why, in a line under the list, and its one button (the web's `SettingNote` with an action). */
export function AskLine({
  icon,
  text,
  link,
  action,
  disabled = false,
  onPress,
}: {
  icon: "mail" | "info" | "clock";
  text: string;
  /** A link after the words ("Ver uso"). */
  link?: { label: string; onPress: () => void };
  action: string;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <>
      <Note icon={icon} live inset>
        {text}
        {link ? (
          <>
            {" "}
            <Text variant="small" accessibilityRole="link" style={styles.link} onPress={link.onPress}>
              {link.label}
            </Text>
          </>
        ) : null}
      </Note>
      <View style={styles.ask}>
        <Button variant="primary" label={action} wide disabled={disabled} onPress={onPress} />
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  // Under its line, on the groups' sides.
  ask: { paddingHorizontal: 16, paddingTop: 12 },
  link: { textDecorationLine: "underline" },
});
