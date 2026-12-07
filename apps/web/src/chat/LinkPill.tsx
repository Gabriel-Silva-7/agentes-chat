import {
  linkPillLabel,
  linkPillText,
  type LinkPill as Pill,
  type SitePill as SitePillOf,
} from "@agenteschat/client/lib/link-pills";
import { Icon, type IconName } from "@agenteschat/ui";
import { type CSSProperties, useState } from "react";
import { useTranslation } from "react-i18next";

const KIND_ICON: Record<NonNullable<Pill["kind"]>, IconName> = {
  pull: "gitPull",
  merge: "gitPull",
  issue: "issue",
};

/**
 * A bare address of a known service (`linkPill`), as a pill like a #channel's: the service's logo and a few words. It
 * stays an ordinary link: the same new tab, the full address on hover, in its context menu and when copied
 * (`copyPillAddresses`).
 */
export function LinkPill({ href, pill }: { href: string; pill: Pill }) {
  const { t } = useTranslation();
  const mark = {
    "--connector-icon": `url("${pill.iconUrl}")`,
    ...(pill.brandColor ? { "--connector-color": pill.brandColor } : {}),
  } as CSSProperties;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="channel-ref link-pill"
      title={href}
      aria-label={linkPillLabel(t, pill)}
    >
      <span className="link-pill__mark" style={mark} />
      {pill.kind ? (
        <>
          {pill.name}{" "}
          <span className="link-pill__ref">
            <Icon name={KIND_ICON[pill.kind]} size={14} />
            {pill.ref}
          </span>
        </>
      ) : (
        linkPillText(t, pill)
      )}
    </a>
  );
}

/**
 * A bare address of any other site (`sitePill`), drawn as a known service's pill: the site's own icon (its
 * `/favicon.ico`, asked without a referrer; a globe when it has none) and a few words ("tiktok.com/@trips/…"). It stays
 * an ordinary link: the same new tab, the full address on hover, in its context menu and when copied.
 */
export function SitePill({ href, pill }: { href: string; pill: SitePillOf }) {
  // Keyed by the host it failed for: a pill reused for another site tries again.
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="channel-ref link-pill link-pill--site"
      title={href}
    >
      {failed === pill.host ? (
        <span className="link-pill__favicon" aria-hidden="true">
          <Icon name="globe" size={14} />
        </span>
      ) : (
        <img
          className="link-pill__favicon"
          src={`https://${pill.host}/favicon.ico`}
          alt=""
          referrerPolicy="no-referrer"
          draggable={false}
          onError={() => setFailed(pill.host)}
        />
      )}
      {pill.text}
    </a>
  );
}
