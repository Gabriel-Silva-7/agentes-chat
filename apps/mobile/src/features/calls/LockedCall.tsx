import { errorText } from "@agenteschat/client/lib/errors";
import { File } from "expo-file-system";
import { useEffect, useState } from "react";
import { I18nextProvider, useTranslation } from "react-i18next";
import { Image, StyleSheet, View } from "react-native";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import { setupI18n } from "@/providers/i18n";
import { Button, PersonAvatar, Text } from "@/ui";
import { SPACE } from "@/ui/rhythm";
import { ThemeProvider, useTheme } from "@/ui/theme";
import { pushFacesFolder } from "../push-faces/native";
import { readRing } from "./decline";
import { answerLocked } from "./locked";
import { callClock } from "./logic";
import { RoundControl } from "./parts";
import { forgetCall, leaveCall, markActive, noteOngoing, setMic, setSpeaker, useCallSession } from "./session";
import { leaveLocked, openUnlocked } from "./system-ring";

/** What Android hands over: the ring's push, and who calls as its notification drew them. */
export interface LockedCallProps {
  push?: string;
  name?: string;
  /** The caller's id: their saved face's file. */
  face?: string;
  photo?: string;
}

const FACE = 120;
/** How long the end of the call, or why it didn't start, stays before the lock screen comes back. */
const ENDED_MS = 3_000;

const i18n = setupI18n();

/**
 * A call answered on a locked phone, over its lock screen (Android's `LockedCallActivity`, ADR 0298): a root of its own
 * with this call and nothing else of the app, no list, name or word of any conversation. The rest asks for the phone to
 * be unlocked first, and opens in the app.
 */
export function LockedCall(props: LockedCallProps) {
  return (
    <SafeAreaProvider>
      <ThemeProvider>
        <I18nextProvider i18n={i18n}>{props.push ? <Call {...props} /> : null}</I18nextProvider>
      </ThemeProvider>
    </SafeAreaProvider>
  );
}

function Call({ push, name = "", face, photo }: LockedCallProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { callId } = readRing(push);
  const session = useCallSession();
  const mine = session?.callId === callId ? session : null;
  const [failed, setFailed] = useState<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: answered once, as it opens.
  useEffect(() => {
    let left = false;
    answerLocked(readRing(push), () => left).catch((error) => setFailed(errorText(t, error, i18n.language)));
    return () => {
      left = true;
      forgetCall();
    };
  }, []);
  const on = mine !== null && mine.status !== "ended";
  const over = failed !== null || mine?.status === "ended";
  useEffect(() => {
    if (!over) return;
    const gone = setTimeout(leaveLocked, ENDED_MS);
    return () => clearTimeout(gone);
  }, [over]);
  const startedAt = mine?.startedAt ?? 0;
  useEffect(() => {
    if (on) noteOngoing(name, startedAt);
  }, [on, name, startedAt]);
  const joining = !on || mine.status === "connecting";
  return (
    <View
      style={[styles.page, { backgroundColor: colors.bg, paddingTop: insets.top, paddingBottom: insets.bottom }]}
      onTouchStart={markActive}
    >
      <View style={styles.centre}>
        <CallerFace name={name} face={face} photo={photo} />
        <Text variant="display2" numberOfLines={2} style={styles.centred}>
          {name}
        </Text>
        <Text variant="callout" tone="muted" style={styles.centred} accessibilityLiveRegion="polite">
          {failed ??
            (over ? (
              t("mobile.phoneCall.endedTitle")
            ) : joining ? (
              t("mobile.phoneCall.connecting")
            ) : mine.status === "reconnecting" ? (
              t("mobile.phoneCall.reconnecting")
            ) : mine.status === "lost" ? (
              t("call.drop.lost")
            ) : (
              <Clock from={startedAt} />
            ))}
        </Text>
        {over ? null : (
          <Button variant="secondary" label={t("auth.desktop.openApp")} onPress={openUnlocked} disabled={joining} />
        )}
      </View>
      {over ? null : (
        <View style={styles.controls}>
          <RoundControl
            icon={mine?.mic === false ? "micOff" : "mic"}
            label={t(mine?.mic === false ? "mobile.phoneCall.unmute" : "mobile.phoneCall.mute")}
            on={mine?.mic === false}
            disabled={joining || mine.micBlocked}
            onPress={() => void setMic(!mine?.mic)}
          />
          <RoundControl
            icon="sound"
            label={t("mobile.phoneCall.speaker")}
            on={mine?.speaker ?? true}
            disabled={joining}
            onPress={() => void setSpeaker(!mine?.speaker)}
          />
          <RoundControl
            icon="callEnd"
            label={t("mobile.phoneCall.leave")}
            danger
            onPress={() => {
              void leaveCall("left");
              leaveLocked();
            }}
          />
        </View>
      )}
    </View>
  );
}

/** Not `useNow`, which stops with the app away: it is, though its call is on screen. */
function Clock({ from }: { from: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(clock);
  }, []);
  return callClock(Math.max(0, now - from));
}

/** As the ring drew them, round: the face the app saved, else their photo or initial. */
function CallerFace({ name, face, photo }: Pick<LockedCallProps, "name" | "face" | "photo">) {
  const [saved] = useState(() => {
    const folder = face ? pushFacesFolder() : null;
    const file = folder && new File(folder, `${face}.png`);
    return file?.exists ? file.uri : null;
  });
  if (saved) return <Image source={{ uri: saved }} style={styles.face} accessible={false} />;
  return (
    <View style={styles.face}>
      <PersonAvatar name={name || "?"} size={FACE} photo={photo ? { uri: photo } : null} />
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  centre: { flex: 1, alignItems: "center", justifyContent: "center", gap: SPACE[4], padding: SPACE[6] },
  centred: { textAlign: "center" },
  face: { width: FACE, height: FACE, borderRadius: FACE / 2, overflow: "hidden" },
  controls: { flexDirection: "row", justifyContent: "space-around", paddingBottom: SPACE[8] },
});
