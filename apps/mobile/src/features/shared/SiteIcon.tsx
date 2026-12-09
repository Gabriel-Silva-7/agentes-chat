import { siteDomain, siteIconPath } from "@agenteschat/adapters/site-domain";
import { siteName } from "@agenteschat/client/lib/sites";
import { Image as SiteImage } from "expo-image";
import { type ReactNode, useState } from "react";
import { Text as RNText, StyleSheet, View } from "react-native";
import { serverUrl } from "@/lib/server";
import { useColors } from "./hooks";

/** A site's paper and letter, the same in both themes (the web's `--site-paper`, `--site-ink`). */
export const SITE_PAPER = "#ffffff";
const SITE_INK = "#111111";
/** Sites whose icon didn't load while the app ran: their letter at once, without asking again. */
const failed = new Set<string>();

/**
 * A site's icon, as the server keeps it (ADR 0278 §9; the web's `SiteIcon`): asked by its registrable domain, never from
 * the site. While it loads, the empty tile; with none, the site's first letter, or `fallback` (a globe where one stood).
 * One `size`-point tile whatever it shows, so the line never shifts. Decorative: the words beside name it.
 */
export function SiteIcon({ host, size = 18, fallback }: { host: string; size?: number; fallback?: ReactNode }) {
  const c = useColors();
  const [, retry] = useState(0);
  const domain = siteDomain(host.replace(/:\d+$/, ""));
  if (fallback && (!domain || failed.has(domain))) return fallback;
  const uri = domain && !failed.has(domain) ? `${serverUrl()}${siteIconPath(domain)}` : null;
  const inner = Math.round(size * 0.78);
  return (
    <View
      style={[
        styles.siteIcon,
        { width: size, height: size, borderRadius: Math.round(size * 0.28), borderColor: c.line2 },
      ]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {uri && domain ? (
        <SiteImage
          source={{ uri }}
          cachePolicy="memory-disk"
          style={{ width: inner, height: inner }}
          contentFit="contain"
          onError={() => {
            failed.add(domain);
            retry((n) => n + 1);
          }}
        />
      ) : (
        <RNText style={[styles.siteLetter, { fontSize: Math.round(size * 0.55) }]} allowFontScaling={false}>
          {siteName(host).charAt(0)}
        </RNText>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  siteIcon: {
    borderWidth: StyleSheet.hairlineWidth,
    backgroundColor: SITE_PAPER,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  siteLetter: { color: SITE_INK, fontWeight: "700", textTransform: "uppercase" },
});
