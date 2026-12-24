import { useEffect } from "react";
import { type DesktopRing, inDesktopApp, thisMac } from "@/lib/desktop";
import { setBroughtByRing } from "@/lib/unseen";

let last: Promise<unknown> = Promise.resolve();

/** A click meant for the app in use can land here as the window appears under it. */
const STRAY_MS = 500;
/** The person was elsewhere as the call began to ring. */
let elsewhere = false;
let strayUntil = 0;
const settle = () => {
  strayUntil = elsewhere ? Date.now() + STRAY_MS : 0;
};

/**
 * Tells the desktop app of this page's ring, one word at a time: it answers once its window has moved, and an end that
 * overtook its start would leave the window in front. An older app refuses, and the ring has its notification alone.
 */
export function tellRing(state: DesktopRing) {
  if (!inDesktopApp()) return;
  // Before the app is asked: the page hears that its window shows before the app answers.
  if (state === "on") {
    setBroughtByRing(true);
    elsewhere = !document.hasFocus();
    settle();
  }
  const told = last
    .then(() => thisMac.ring(state))
    // Its window moved by now, however long that took.
    .then(() => state === "on" && settle())
    .catch(() => {})
    .then(() => {
      if (state !== "on" && last === told) setBroughtByRing(false);
    });
  last = told;
}

/**
 * Whether the desktop app's window came to someone who was elsewhere: a press beside the ring dialog may be meant for
 * what the window came over, and ends nothing.
 */
export const ringCameToThem = () => elsewhere && inDesktopApp();

/**
 * While a call rings here (`callId`), the desktop app's window is in front, without the keyboard (ADR 0265). Declined
 * and answered here are told by their buttons (`tellRing`), before the end this says. Another call in its place says
 * `on` again, with no end between: the window would go and come back.
 */
export function useRingWindow(callId: string | null) {
  const ringing = callId !== null;
  useEffect(() => {
    if (callId) tellRing("on");
  }, [callId]);
  useEffect(() => {
    if (!ringing || !inDesktopApp()) return;
    let stray = false;
    const drop = (e: Event) => {
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    const press = (e: Event) => {
      stray = Date.now() < strayUntil;
      if (stray) drop(e);
    };
    // The keyboard's and a screen reader's clicks have no press, and `detail` 0.
    const click = (e: MouseEvent) => {
      if (stray && e.detail > 0) drop(e);
    };
    window.addEventListener("pointerdown", press, true);
    window.addEventListener("click", click, true);
    return () => {
      window.removeEventListener("pointerdown", press, true);
      window.removeEventListener("click", click, true);
      tellRing("over");
    };
  }, [ringing]);
}
