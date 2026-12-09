import type { ReactNode } from "react";
import { type StyleProp, StyleSheet, View, type ViewStyle } from "react-native";
import Animated, { FadeInDown, FadeOut } from "react-native-reanimated";
import { ACT_LINE } from "./ActLine";
import { BUTTON_SIZES, Button } from "./Button";
import { linePlate, useFieldGlass } from "./Composer";
import { Icon, type IconName } from "./Icon";
import { LineIcon } from "./LineIcon";
import { withAlpha } from "./palette";
import { useWide } from "./TwoPane";
import { useReducedMotion, useTheme } from "./theme";

/**
 * A notice and its way out (an agent with no AI and Connect above the box, a session that failed and Try again), as
 * the web kit's `Notice`: its icon on the words' first line. On a phone the action goes under the words, as wide as
 * the notice. On a wide screen it sits beside them while they fit on one line (`ACT_LINE`), the icon and their first
 * line on the button's middle. A quiet one has no plate of its own on iOS 26's glass (`linePlate`); a failure keeps
 * its tint there.
 */
export function Notice({
  tone = "neutral",
  icon,
  action,
  style,
  children,
}: {
  tone?: "neutral" | "danger";
  icon: IconName;
  action?: { label: string; onPress: () => void; loading?: boolean };
  /** Where it stands: above the box by default. */
  style?: StyleProp<ViewStyle>;
  /** The words, in the small type. */
  children: ReactNode;
}) {
  const { colors } = useTheme();
  const glass = useFieldGlass();
  const reduced = useReducedMotion();
  const beside = useWide() && action !== undefined;
  const danger = tone === "danger";
  const sign = danger ? colors.danger : colors.ink2;
  const button = action ? (
    <Button
      variant="secondary"
      size="sm"
      wide={!beside}
      label={action.label}
      loading={action.loading}
      onPress={action.onPress}
    />
  ) : null;
  return (
    <Animated.View
      entering={reduced ? undefined : FadeInDown.duration(220)}
      exiting={reduced ? undefined : FadeOut.duration(160)}
      accessibilityRole={danger ? "alert" : undefined}
      accessibilityLiveRegion="polite"
      style={[
        styles.notice,
        beside ? styles.besideEnd : null,
        danger ? { backgroundColor: withAlpha(colors.danger, 0.09) } : linePlate(colors, glass),
        style,
      ]}
    >
      {beside ? (
        <View style={styles.row}>
          <View style={styles.atButton}>
            <Icon name={icon} size={15} color={sign} />
          </View>
          <View style={[ACT_LINE.row, styles.line]}>
            <View style={[ACT_LINE.text, styles.atButtonText]}>{children}</View>
            {button}
          </View>
        </View>
      ) : (
        <>
          <View style={styles.row}>
            <LineIcon variant="small" name={icon} size={15} color={sign} />
            <View style={styles.words}>{children}</View>
          </View>
          {button}
        </>
      )}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  // The connection line's shape ("tato com canto"), in the quiet fill (none on iOS 26's glass: `linePlate`).
  notice: {
    gap: 8,
    marginHorizontal: 4,
    marginBottom: 8,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderTopLeftRadius: 10,
    borderTopRightRadius: 10,
    borderBottomRightRadius: 10,
    borderBottomLeftRadius: 3,
  },
  // A button at the end stands as far from the edge as from the top and the bottom.
  besideEnd: { paddingRight: 8 },
  row: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
  words: { flex: 1, minWidth: 0 },
  line: { flex: 1, minWidth: 0, rowGap: 8, columnGap: 16 },
  // The small button's height: the first line (20) and the icon sit on its middle.
  atButton: { height: BUTTON_SIZES.sm.height, justifyContent: "center" },
  atButtonText: { paddingTop: (BUTTON_SIZES.sm.height - 20) / 2 },
});
