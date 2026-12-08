import { serverText } from "@agenteschat/i18n";
import type { AppLocale } from "@agenteschat/i18n/locale";

/**
 * The app's places an engine text may send a person to: each with its address inside the workspace and the app's own
 * strings along the way, so an agent names a place as that person's app shows it, with a link that opens it. Texts are
 * English: they take a place from here (`place`, `placeName`), never spell one by hand (`test/places.test.ts`). No engine
 * import here: constants all over the engine read it as they load.
 */
const SETTINGS = "settings.title";
const CONNECTORS = "access.kind.connectors";
const PLACES = {
  about_you: { path: "/settings/general", names: [SETTINGS, "settings.section.generalPersonal"] },
  workspace: { path: "/settings/general", names: [SETTINGS, "settings.group.org"] },
  ai: { path: "/settings/usage", names: [SETTINGS, "settings.section.usage"] },
  billing: { path: "/settings/billing", names: [SETTINGS, "settings.section.billing"] },
  connectors: { path: "/settings/connectors", names: [SETTINGS, CONNECTORS] },
  connectors_browse: { path: "/settings/connectors", names: [SETTINGS, CONNECTORS, "connectors.store.browse"] },
  connectors_address: { path: "/settings/connectors", names: [SETTINGS, CONNECTORS, "connectors.otherConnect"] },
  connectors_who: { path: "/settings/connectors", names: [SETTINGS, CONNECTORS, "connectors.who"] },
  github_repositories: { path: "/settings/connectors", names: [SETTINGS, CONNECTORS, "githubApp.title"] },
  vault: { path: "/settings/vault", names: [SETTINGS, "settings.section.vault"] },
  vault_connections: { path: "/settings/vault", names: [SETTINGS, "settings.section.vault", "vault.tab.connections"] },
  devices: { path: "/settings/devices", names: [SETTINGS, "settings.section.devices"] },
  voice: { path: "/settings/voice", names: [SETTINGS, "settings.section.voice"] },
  routines: { path: "/routines", names: ["shell.routines"] },
  /** On the page of the agent the text is for (`{agentId}`). */
  agent_access: { path: "/agents/{agentId}?tab=access", names: ["agentPage.tabs.access"] },
  agent_usage: { path: "/agents/{agentId}?tab=usage", names: ["agentPage.tabs.usage"] },
} as const satisfies Record<string, { path: string; names: readonly string[] }>;

export type Place = keyof typeof PLACES;
const IDS = Object.keys(PLACES) as Place[];

/** A place's name as the app shows it in `locale` ("Settings › Vault", "Configurações › Cofre"), with no link. */
export const placeName = (id: Place, locale: AppLocale = "en") =>
  PLACES[id].names.map((key) => serverText(locale, key)).join(" › ");

/**
 * A place inside a tool's answer: the Tool Gateway puts it in the words of the person behind the run, with its full
 * address (`localizePlaces`). Where nothing does, it still reads as English.
 */
export const place = (id: Place) => `[${placeName(id)}](${PLACES[id].path})`;

const BY_TEXT = new Map(IDS.map((id) => [place(id), id]));
const PLACE = /\[[^\][\n]+\]\(\/(?:settings|routines|agents)[^)\s]*\)/g;

let base = "";
/** This server's own address, at boot: what a place's link starts with. */
export function setPlacesUrl(publicUrl: string) {
  base = publicUrl.replace(/\/+$/, "");
}

interface PlaceFor {
  orgId: string;
  agentId: string;
}

const linked = (id: Place, locale: AppLocale, { orgId, agentId }: PlaceFor) =>
  `[${placeName(id, locale)}](${base}/org/${orgId}${PLACES[id].path.replace("{agentId}", agentId)})`;

/** `text` with each `place` in it as `locale` names it and a link that opens it; anything else is left as it is. */
export const localizePlaces = (text: string, locale: AppLocale, to: PlaceFor) =>
  text.replace(PLACE, (found) => {
    const id = BY_TEXT.get(found);
    return id ? linked(id, locale, to) : found;
  });

/** Whether `localizePlaces` has anything to change. */
export const namesPlace = (text: string) => text.match(PLACE)?.some((found) => BY_TEXT.has(found)) ?? false;

/**
 * The places a prompt names, as the person's app shows them. The prompt itself stays English and the same for everyone
 * (its cached prefix), so this goes with what changes per turn. Null when it names none.
 */
export function placesNote(prompt: string, locale: AppLocale, to: PlaceFor): string | null {
  const named = IDS.filter((id) =>
    id === "vault"
      ? /\b[Tt]he Vault\b/.test(prompt)
      : PLACES[id].names[0] === SETTINGS && prompt.includes(placeName(id)),
  );
  if (named.length === 0) return null;
  return `# Places in their app\nName these as their app does, with the link:\n${named
    .map((id) => (locale === "en" ? `- ${linked(id, locale, to)}` : `- ${placeName(id)}: ${linked(id, locale, to)}`))
    .join("\n")}`;
}
