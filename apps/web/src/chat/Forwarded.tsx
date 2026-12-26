import { clockAt } from "@agenteschat/client/lib/format";
import type { Forwarded } from "@agenteschat/client/lib/forward";
import { Icon } from "@agenteschat/ui";
import { useTranslation } from "react-i18next";
import { ClippedBody } from "@/chat/ClippedBody";
import { MessageBody } from "@/chat/MessageBody";
import { AuthorFace } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { Trans } from "@/i18n/Trans";
import "./forwarded.css";

/** Whose message was passed on: "Forwarded from", their face, their name and when they wrote it. */
export function ForwardedFrom({ forwarded: f, className }: { forwarded: Forwarded; className: string }) {
  const { t, i18n } = useTranslation();
  const dir = useDirectory(useOrg().org.id);
  // The directory's current name; the one saved with the message when they are gone.
  const known =
    f.author.type === "agent"
      ? dir.agentById.get(f.author.id ?? "")?.name
      : dir.memberById.get(f.author.id ?? "")?.name;
  const name = known || f.authorName || dir.authorName(f.author);
  return (
    <span className={`fwd-from ${className}`}>
      <Icon name="forward" size={14} />
      <Trans
        t={t}
        i18nKey="forward.from"
        components={{
          who: (
            <span className="fwd-from__who ac-iconline">
              <AuthorFace author={f.author} name={name} size="xs" />
              <span className="fwd-from__name">{name}</span>
            </span>
          ),
        }}
      />
      {f.createdAt && <time dateTime={f.createdAt}>{clockAt(i18n.language, f.createdAt)}</time>}
    </span>
  );
}

/** A message passed on (ADR 0337), whole, in a block of its own inside the one that brings it; deleted since, only that. */
export function ForwardedBlock({ id, forwarded, own }: { id: string; forwarded: Forwarded; own: boolean }) {
  const { t } = useTranslation();
  const dir = useDirectory(useOrg().org.id);
  const block = own ? "fwd fwd--own" : "fwd";
  if (forwarded.deleted)
    return (
      <div className={block}>
        <span className="msg-quote msg-quote--gone">
          <Icon name="forward" size={14} />
          {t("channel.quoteGone")}
        </span>
      </div>
    );
  return (
    <div className={block}>
      <ForwardedFrom forwarded={forwarded} className="fwd__head" />
      <ClippedBody id={`${id}-f`}>
        {(clip) => (
          <MessageBody
            className={clip}
            body={forwarded.body}
            resolveMention={dir.mentionName}
            mentionTone={dir.mentionTone}
          />
        )}
      </ClippedBody>
    </div>
  );
}
