import {
  keys,
  type Message,
  type Proposal,
  useApplyProposal,
  useCardProposals,
  useDecideProposals,
  useModelLabel,
  useUndoProposal,
} from "@agenteschat/client";
import { upperFirst } from "@agenteschat/client/lib/format";
import {
  appLabel,
  type ChangedLine,
  cardHead,
  changedLines,
  changedSentence,
  changeView,
  firstChange,
  messageProposalCards,
  proposalSections,
  proposalTarget,
  proposalTitle,
  proposerOf,
  removalOf,
  settingLineText,
} from "@agenteschat/client/lib/proposals";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import { Button, Chip, DiffView, Icon, LineIcon, MESSAGE_CARD_X, RowAction, Text, useTheme } from "@/ui";
import { boldRuns } from "../chat/actions";
import { type AskAnswer, AskCard, AskFoot } from "../chat/asks";
import { useCardTop, useMessageCardFrame } from "../chat/look";
import { MessageText } from "../chat/MessageText";
import { IconTile } from "../connectors/ConnectorIcon";
import { useFailed } from "../routines/hooks";
import { Face } from "../shared/Face";
import { useDirectory, useMeId, useWhen } from "../shared/hooks";
import { proposalOutcome } from "./logic";

/** The proposal cards an agent's message carries (`meta.memoryUpdates`, or an older `meta.proposalId`). */
export function InstructionProposals({ message: m }: { message: Message }) {
  return (
    <>
      {messageProposalCards(m.meta).map((ids) => (
        <InstructionProposalCard key={ids.join(",")} ids={ids} />
      ))}
    </>
  );
}

/**
 * The web's card for what an agent proposed (its own or its teammates' instructions, roles and apps, or the org
 * context): each change once, and how it ended. Nobody is asked to decide it (ADR 0219): the agent's review applies
 * it or leaves it out a few seconds after, so it reads "Reviewing…" until then, then who applied it, the review's why
 * under it and Undo while the viewer may put it back. With several rows, each says how it ended on its own line.
 */
export function InstructionProposalCard({ ids }: { ids: string[] }) {
  const { orgId } = useOrg();
  const rows = useCardProposals(orgId, ids);
  if (rows.length === 0) return null;
  return changeView(rows) === "card" ? (
    <ProposalRowsCard id={ids.join(",")} rows={rows} />
  ) : (
    <ChangeInChat rows={rows} />
  );
}

const hasText = (p: Proposal) =>
  p.target.type === "agent_instructions" || p.target.type === "org_context" || p.target.type === "skill";

/**
 * A change a person asked for, as on the web: what was made is one quiet line with "See the change" and Undo, and what
 * waits for the viewer's tap is one question with one button.
 */
export function ChangeInChat({ rows }: { rows: Proposal[] }) {
  const ask = rows.filter((p) => p.applicable);
  return (
    <>
      {rows
        .filter((p) => !p.applicable)
        .map((p) => (
          <ChangeLine key={p.id} p={p} />
        ))}
      {ask.length > 0 ? <ChangeQuestion rows={ask} /> : null}
    </>
  );
}

/** "Changed the instructions of Ada", on the card of the agent's other receipts. */
function ChangeLine({ p }: { p: Proposal }) {
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const { org } = useOrg();
  const dir = useDirectory();
  const meId = useMeId();
  const card = useMessageCardFrame();
  const top = useCardTop();
  const undone = p.status === "undone";
  const made = changeView([p]) === "line";
  const agentName = (id: string) => dir.anyAgent(id)?.name || t("channel.unknownAgent");
  const runs = boldRuns(
    made ? changedSentence(t, p, agentName) : upperFirst(proposalTarget(t, p, agentName, org ?? ""), i18n.language),
  );
  return (
    <View style={top}>
      <View style={[styles.change, card.style]}>
        <LineIcon name={p.target.type === "skill" ? "book" : "agent"} size={15} color={colors.muted} variant="small" />
        <View style={styles.fit}>
          <Text variant="small" tone={undone ? "faint" : "ink2"} style={undone && styles.struck}>
            {runs.map((r) =>
              r.bold ? (
                <Text key={r.text} variant="small" tone={undone ? "faint" : "ink"} style={styles.bold}>
                  {r.text}
                </Text>
              ) : (
                r.text
              ),
            )}
          </Text>
          {made && !undone ? (
            <ChangeEnd p={p} />
          ) : (
            <Text variant="caption" tone="faint">
              {proposalOutcome(t, p, meId).words}
            </Text>
          )}
        </View>
      </View>
    </View>
  );
}

/** Under a made change's sentence: a setting's values, or "See the change" for a text, and Undo. */
export function ChangeEnd({ p }: { p: Proposal }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const text = hasText(p);
  return (
    <>
      <SettingChange p={p} />
      {text || p.undoable ? (
        <View style={styles.ends}>
          {text ? <RowAction strong label={t("ask.seeChange")} onPress={() => setOpen(!open)} /> : null}
          {p.undoable ? <UndoProposal id={p.id} row /> : null}
        </View>
      ) : null}
      {open ? <Diffs lines={[changedLines(p)]} /> : null}
    </>
  );
}

/** The same under an agent's receipt, for who may see the change. */
export function ReceiptChange({ proposalId }: { proposalId: string }) {
  const { orgId } = useOrg();
  const [p] = useCardProposals(orgId, [proposalId]);
  return p ? <ChangeEnd p={p} /> : null;
}

/** "Should I make this change?", what changes, and the one button that makes all of it. */
function ChangeQuestion({ rows }: { rows: Proposal[] }) {
  const { t, i18n } = useTranslation();
  const { orgId, org } = useOrg();
  const dir = useDirectory();
  const failed = useFailed();
  const decide = useDecideProposals(orgId);
  const first = rows[0] as Proposal;
  const agentName = (id: string) => dir.anyAgent(id)?.name || t("channel.unknownAgent");
  const deleting = removalOf(rows) === "delete";
  const texts = rows.filter(hasText);
  return (
    <AskCard
      id={first.id}
      kind="question"
      agentId={proposerOf(first)}
      waitsFor="you"
      lead={deleting ? t("rightHand.remove.deleteTitle", { count: rows.length }) : t("proposals.askChange")}
      well={{
        tile: <IconTile name={texts.length > 0 ? "file" : "agent"} size={20} bare />,
        title: rows
          .map((p) =>
            deleting ? agentName(p.agentId) : upperFirst(proposalTarget(t, p, agentName, org ?? ""), i18n.language),
          )
          .join(", "),
        ...(deleting ? { detail: t("rightHand.remove.deleteHelp") } : {}),
        more:
          texts.length > 0 ? { label: t("ask.seeChange"), content: <Diffs lines={texts.map(changedLines)} /> } : null,
      }}
      body={deleting ? undefined : rows.map((p) => <SettingChange key={p.id} p={p} />)}
      foot={
        <AskFoot>
          <Button
            variant="primary"
            size="card"
            wide
            label={t(deleting ? "rightHand.remove.deleteNow" : "proposals.makeChange")}
            loading={decide.isPending}
            onPress={() => decide.mutate({ accept: rows.map((p) => p.id) }, { onError: failed })}
          />
        </AskFoot>
      }
    />
  );
}

/** The card for rows already read (the history of agents' improvements reads them all at once, not one per card). */
export function ProposalRowsCard({ id, rows }: { id: string; rows: Proposal[] }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory();
  const when = useWhen();
  const { colors } = useTheme();
  const meId = useMeId();
  const [first] = rows;
  if (!first) return null;
  const agentName = (agentId: string) => dir.anyAgent(agentId)?.name || t("channel.unknownAgent");
  const orgName = org?.name ?? "";
  const head = cardHead(t, rows, agentName(proposerOf(first)), agentName, org ?? orgName);
  const runs = boldRuns(t(head.key, head.values) as string);
  const many = rows.length > 1;
  const reviewing = rows.some((p) => proposalOutcome(t, p, meId).reviewing);
  const rowList = (list: Proposal[]) => (
    <>
      {list.map((p) => {
        const name = p.target.type === "org_context" ? orgName : agentName(p.agentId);
        const outcome = proposalOutcome(t, p, meId);
        return (
          <View key={p.id} style={styles.row}>
            <View style={styles.line}>
              {p.target.type === "org_context" ? (
                <Icon name="members" size={24} color={colors.ink2} />
              ) : (
                <Face who={{ type: "agent", id: p.agentId }} size={24} live={false} />
              )}
            </View>
            <View style={styles.fill}>
              <View style={styles.line}>
                <Text variant="body" style={styles.bold} numberOfLines={1}>
                  {name}
                </Text>
              </View>
              <SettingChange p={p} />
              <Text variant="footnote" tone="muted">
                {outcome.words}
              </Text>
              <ReviewWhy why={outcome.why} />
              {/* Under the words, at their start: never beside them (`row`). */}
              {p.undoable ? <UndoProposal id={p.id} row /> : p.applicable ? <ApplyProposal id={p.id} row /> : null}
            </View>
          </View>
        );
      })}
    </>
  );
  const groups = proposalSections(rows);
  const texts = groups.flatMap((g) => (g.kind === "text" && g.lines.length > 0 ? [g] : []));
  const firstLine = firstChange(texts[0]?.lines);
  const change =
    texts.length > 0 ? { label: t("ask.seeChange"), content: <Diffs lines={texts.map((g) => g.lines)} /> } : null;
  const only = many ? undefined : first;
  // One row: how it ended where a request's decision would be, the review's why under it, and Undo. Several: each row
  // says it on its own line, and the card's foot stays empty.
  const single = only ? proposalOutcome(t, only, meId) : null;
  const answer: AskAnswer | null =
    only && single && !single.reviewing
      ? {
          done: single.applied,
          words: single.words,
          time: single.at ? when.short(single.at) : undefined,
          note: single.why,
          actions: only.undoable ? (
            <UndoProposal id={only.id} />
          ) : only.applicable ? (
            <ApplyProposal id={only.id} />
          ) : null,
        }
      : null;
  return (
    <AskCard
      id={id}
      kind="proposal"
      agentId={proposerOf(first)}
      waitsFor={reviewing ? t("mobile.proposals.reviewing") : null}
      answer={answer}
      ended={many && !reviewing}
      lead={only ? proposalTitle(t, only, org ?? orgName, agentName) : runs.map((r) => r.text).join("")}
      well={
        only
          ? {
              tile: <IconTile name={only.target.type === "agent_access" ? "bolt" : "file"} size={20} bare />,
              // Written to follow "propõe ·", lowercase in most languages: a title starts with a capital.
              title: upperFirst(proposalTarget(t, only, agentName, org ?? orgName), i18n.language),
              detail:
                only.target.type === "agent_role"
                  ? t("proposals.roleLine", { from: only.before, to: only.after })
                  : firstLine?.text,
              more: change,
            }
          : firstLine
            ? { tile: <IconTile name="file" size={20} bare />, title: firstLine.text, more: change }
            : null
      }
      body={
        only ? (
          only.target.type === "agent_access" ? (
            <SettingChange p={only} />
          ) : undefined
        ) : (
          rowList(groups.flatMap((g) => g.rows))
        )
      }
    />
  );
}

/**
 * A row's review line under how it ended, at most `WHY_LINES` lines: the whole of it shows with the change alone (its
 * card in Agent improvements, where the line is the card's note).
 */
export const WHY_LINES = 3;

export function ReviewWhy({ why }: { why: string | null }) {
  return why ? (
    <Text variant="footnote" tone="faint" numberOfLines={WHY_LINES}>
      {why}
    </Text>
  ) : null;
}

/**
 * Undo on a change that was applied (ADR 0219), by whoever may make it: the row comes back undone, and the agents are
 * read again (what it put back). `row`: the word under a row's words, at their start (`styles.under`); else the card's
 * words.
 */
export function UndoProposal({ id, row = false }: { id: string; row?: boolean }) {
  const { t } = useTranslation();
  const { orgId } = useOrg();
  const qc = useQueryClient();
  const failed = useFailed();
  const undo = useUndoProposal(orgId);
  const onPress = () =>
    undo.mutate(id, {
      onSuccess: () => void qc.invalidateQueries({ queryKey: keys.agents(orgId) }),
      onError: failed,
    });
  return row ? (
    <View style={styles.under}>
      <RowAction strong label={t("teamWeek.undo")} disabled={undo.isPending} onPress={onPress} />
    </View>
  ) : (
    <Button variant="text" size="card" label={t("rightHand.card.undo")} loading={undo.isPending} onPress={onPress} />
  );
}

/**
 * "Make the change" on one not made yet, by whoever may make it: made as them, the row then reads applied by them. `row`: the word under a row's words, at their start (`styles.under`); else the card's words.
 */
export function ApplyProposal({ id, row = false }: { id: string; row?: boolean }) {
  const { t } = useTranslation();
  const { orgId } = useOrg();
  const failed = useFailed();
  const apply = useApplyProposal(orgId);
  const onPress = () => apply.mutate(id, { onError: failed });
  return row ? (
    <View style={styles.under}>
      <RowAction strong label={t("proposals.makeChange")} disabled={apply.isPending} onPress={onPress} />
    </View>
  ) : (
    <Button variant="text" size="card" label={t("proposals.makeChange")} loading={apply.isPending} onPress={onPress} />
  );
}

/** What "See the change" opens: each change once. */
function Diffs({ lines }: { lines: ChangedLine[][] }) {
  return (
    <>
      {lines.map((l) => (
        <ProseDiff key={l.map((x) => x.text).join("\n")} lines={l} />
      ))}
    </>
  );
}

/** A change to instructions or the context as the web draws it: Markdown blocks, added on green, removed on red. */
function ProseDiff({ lines }: { lines: ChangedLine[] }) {
  const { t } = useTranslation();
  return (
    <DiffView
      prose
      lines={lines}
      render={(text, kind) => <MessageText body={text} small muted={kind === "del"} selectable={false} />}
      folded={(count) => t("proposals.sameLines", { count })}
    />
  );
}

/** What a row that is no text changes: "Função: Dev → Revisora", a setting's values, or a chip per app on or off. */
function SettingChange({ p }: { p: Proposal }) {
  const { t, i18n } = useTranslation();
  const dir = useDirectory();
  const modelLabel = useModelLabel();
  if (p.target.type === "agent_role")
    return (
      <Text variant="footnote" tone="muted">
        {t("proposals.roleLine", { from: p.before, to: p.after })}
      </Text>
    );
  if (p.target.type === "agent_settings")
    return (p.settings ?? []).map((l) => {
      const line = settingLineText(t, i18n.language, l, {
        model: (id) => modelLabel(id) ?? id,
        person: (id) => dir.memberById.get(id)?.name,
        channel: () => undefined,
        role: () => undefined,
      });
      return (
        <Text key={`${l.field}:${line.field}`} variant="footnote" tone="muted">
          {`${line.field}: ${line.from} → ${line.to}`}
        </Text>
      );
    });
  if (p.target.type !== "agent_access") return null;
  return (
    <View style={styles.chips}>
      {(p.access ?? []).map((l) => (
        <Chip
          key={l.id}
          icon={l.on ? "plus" : "x"}
          label={t(l.on ? "proposals.accessOn" : "proposals.accessOff", { app: appLabel(t, l) })}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  /** A row's first line: the face and the name sit centered on it. */
  line: { minHeight: 28, justifyContent: "center" },
  fill: { flex: 1, minWidth: 0, gap: 4 },
  bold: { fontWeight: "600" },
  /** An agent's receipt of one change (Receipts.tsx `card` and `one`). */
  change: {
    alignSelf: "flex-start",
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    paddingVertical: 12,
    paddingHorizontal: MESSAGE_CARD_X,
    borderWidth: StyleSheet.hairlineWidth,
    borderTopLeftRadius: 6,
    borderTopRightRadius: 14,
    borderBottomRightRadius: 14,
    borderBottomLeftRadius: 14,
  },
  fit: { flexShrink: 1, minWidth: 0 },
  struck: { textDecorationLine: "line-through" },
  ends: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 24, marginLeft: -4 },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  /**
   * A row's action under its words, at their start: its word's ink on their edge (RowAction pads the word 4 each side).
   * Beside them it took half the row, and a long why wrapped every two or three words.
   */
  under: { alignSelf: "flex-start", marginLeft: -4 },
});
