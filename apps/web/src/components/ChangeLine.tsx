import type { AgentAction, Proposal } from "@agenteschat/client";
import { useCardProposals, useDecideProposals, useUndoProposal } from "@agenteschat/client";
import { boldRuns } from "@agenteschat/client/lib/actions";
import { upperFirst } from "@agenteschat/client/lib/format";
import { changedSentence, changeView, proposalTarget, proposerOf, removalOf } from "@agenteschat/client/lib/proposals";
import { Button, cx, diffLines, Icon } from "@agenteschat/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { proposalOutcome, SettingChange } from "@/components/ChatCards";
import { useDirectory } from "@/hooks/useDirectory";
import { useOrg } from "./org-context";
import { ProseDiff } from "./ProseDiff";
import { RequestCard, RequestTile } from "./RequestCard";
import "./agent-actions.css";

/*
 * A change a person asked an agent for (ADR 0092 §5): made, one quiet line like the agent's other receipts, with "See
 * the change" and Undo; not made yet, one question with one button.
 */

const hasText = (p: Proposal) =>
  p.target.type === "agent_instructions" || p.target.type === "org_context" || p.target.type === "skill";

const Change = ({ p, label }: { p: Proposal; label: string }) => (
  <ProseDiff label={label} lines={diffLines(p.before.split("\n"), p.after.split("\n"))} />
);

/** Under a made change's sentence: a setting's old and new value, or "See the change" for a text, and Undo. */
function ChangeEnd({ p }: { p: Proposal }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const undo = useUndoProposal(org.id);
  const [open, setOpen] = useState(false);
  const text = hasText(p);
  return (
    <>
      {!text && <SettingChange p={p} />}
      {(text || p.undoable) && (
        <span className="ag-rc__end">
          {text && (
            <Button variant="link" aria-expanded={open} onClick={() => setOpen(!open)}>
              {t("ask.seeChange")}
            </Button>
          )}
          {p.undoable && (
            <Button variant="link" loading={undo.isPending} onClick={() => undo.mutate(p.id)}>
              {t("proposals.undo")}
            </Button>
          )}
        </span>
      )}
      {open && <Change p={p} label={t("proposals.changeLabel")} />}
    </>
  );
}

/** The same under an agent's receipt, for who may see the change (`agent.settings_changed`). */
export function ReceiptChange({ action: a }: { action: AgentAction }) {
  const { org } = useOrg();
  const id =
    a.kind === "agent.settings_changed" && typeof a.params.proposalId === "string" ? a.params.proposalId : null;
  const [p] = useCardProposals(org.id, id ? [id] : []);
  return p && !a.undoneAt ? <ChangeEnd p={p} /> : null;
}

/** One request's rows (`changeView` `ask` or `line`): a line each, and one question for those the viewer may make. */
export function ChangeInChat({ rows }: { rows: Proposal[] }) {
  const ask = rows.filter((p) => p.applicable);
  return (
    <>
      <ChangeLines rows={rows.filter((p) => !p.applicable)} />
      {ask.length > 0 && <ChangeQuestion rows={ask} />}
    </>
  );
}

function ChangeLines({ rows }: { rows: Proposal[] }) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  if (rows.length === 0) return null;
  const agentName = (id: string) => dir.anyAgent(id)?.name ?? t("channel.unknownAgent");
  return (
    <div className={cx("ag-rcs", rows.length > 1 && "ag-rcs--stack")}>
      {rows.map((p) => {
        const undone = p.status === "undone";
        const made = changeView([p]) === "line";
        const sentence = made
          ? changedSentence(t, p, agentName)
          : upperFirst(proposalTarget(t, p, agentName, org), i18n.language);
        return (
          <div key={p.id} className={cx("ag-rc", undone && "is-undone")}>
            <span className="ag-rc__ic" aria-hidden="true">
              <Icon name={p.target.type === "skill" ? "book" : "settings"} size={16} />
            </span>
            <span className="ag-rc__tx">
              <span className="ag-rc__sentence">
                {boldRuns(sentence).map((r) => (r.bold ? <b key={r.text}>{r.text}</b> : r.text))}
              </span>
              {made && !undone ? (
                <ChangeEnd p={p} />
              ) : (
                <span className="ag-rc__by">{proposalOutcome(t, p, me.user.id)}</span>
              )}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** "Should I make this change?", what changes, and the one button that makes all of it. */
function ChangeQuestion({ rows }: { rows: Proposal[] }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const decide = useDecideProposals(org.id);
  const first = rows[0] as Proposal;
  const agentName = (id: string) => dir.anyAgent(id)?.name ?? t("channel.unknownAgent");
  const deleting = removalOf(rows) === "delete";
  const title = deleting ? t("rightHand.remove.deleteTitle", { count: rows.length }) : t("proposals.askChange");
  const texts = rows.filter(hasText);
  return (
    <RequestCard
      id={first.id}
      kind="question"
      agent={dir.anyAgent(proposerOf(first))}
      label={title}
      mine
      lead={title}
      warning={deleting ? { text: t("rightHand.remove.deleteHelp"), icon: "alert", tone: "warn" } : undefined}
      object={{
        logo: (
          <RequestTile>
            <Icon name={texts.length > 0 ? "file" : "settings"} size={16} />
          </RequestTile>
        ),
        title: rows
          .map((p) =>
            deleting ? agentName(p.agentId) : upperFirst(proposalTarget(t, p, agentName, org), i18n.language),
          )
          .join(", "),
        ...(texts.length > 0 ? { more: t("ask.seeChange") } : {}),
      }}
      details={
        texts.length > 0 ? texts.map((p) => <Change key={p.id} p={p} label={t("proposals.changeLabel")} />) : undefined
      }
      body={
        !deleting && rows.length > texts.length ? (
          <div className="rq__field">
            {rows
              .filter((p) => !hasText(p))
              .map((p) => (
                <SettingChange key={p.id} p={p} />
              ))}
          </div>
        ) : undefined
      }
      actions={
        <Button
          size="sm"
          variant={deleting ? "danger" : "primary"}
          loading={decide.isPending}
          onClick={() => decide.mutate({ accept: rows.map((p) => p.id) })}
        >
          {t(deleting ? "rightHand.remove.deleteNow" : "proposals.makeChange")}
        </Button>
      }
      what={title}
      locked={decide.isPending}
    />
  );
}
