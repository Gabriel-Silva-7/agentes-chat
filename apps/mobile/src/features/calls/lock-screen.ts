import { AppRegistry, Platform } from "react-native";

/**
 * What Android starts of the app without its screens (modules/push-faces, ADR 0298): Decline pressed on a call's
 * notification or over the lock screen, and a call answered there. Their code loads only then.
 */
if (Platform.OS === "android") {
  AppRegistry.registerHeadlessTask("DeclineCall", () => async (data: { push: string }) => {
    const { declineRing } = require("./decline") as typeof import("./decline");
    await declineRing(data.push);
  });
  // Runs for as long as that call's screen is up, which ends it: Android stops the timers of an app that isn't in front.
  AppRegistry.registerHeadlessTask("LockedCall", () => () => new Promise(() => undefined));
  AppRegistry.registerComponent(
    "LockedCall",
    () => (require("./LockedCall") as typeof import("./LockedCall")).LockedCall,
  );
}
