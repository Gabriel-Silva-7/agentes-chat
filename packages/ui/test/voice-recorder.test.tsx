import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { bestVoiceType, isAppleWebKit, useVoiceRecorder } from "../src/components/voice-recorder";
import { fakeMicrophone } from "../testing/microphone";

let restore = () => {};
afterEach(() => {
  cleanup();
  restore();
});

function Recorder({ onRecording }: { onRecording: () => void }) {
  const wave = useRef<HTMLCanvasElement | null>(null);
  const rec = useVoiceRecorder({ onTake: () => {}, onNotice: () => {}, onRecording }, wave);
  return (
    <div>
      <button type="button" {...rec.micProps}>
        Gravar
      </button>
      <button type="button" onClick={rec.togglePause}>
        Pausar
      </button>
      <output>{rec.phase}</output>
    </div>
  );
}

const wait = (ms: number) => act(() => Bun.sleep(ms));

describe("bestVoiceType", () => {
  test("WebM/Opus when the browser records it: what transcribes, not the MP4 it rejects", () => {
    expect(bestVoiceType(() => true)).toBe("audio/webm;codecs=opus");
  });

  test("no WebM at all: MP4, as an iPhone records", () => {
    expect(bestVoiceType((type) => type.startsWith("audio/mp4"))).toBe("audio/mp4;codecs=mp4a.40.2");
  });

  test("WebM without Opus: plain WebM", () => {
    expect(bestVoiceType((type) => type === "audio/webm")).toBe("audio/webm");
  });

  test("nothing the browser takes: empty, and its own default", () => {
    expect(bestVoiceType(() => false)).toBe("");
  });

  test("Safari and iOS keep MP4 first: their AudioContext plays back what they record", () => {
    expect(bestVoiceType(() => true, true)).toBe("audio/mp4;codecs=mp4a.40.2");
  });

  test("Safari and iOS with no MP4 recorder still fall back to WebM", () => {
    expect(bestVoiceType((type) => type.startsWith("audio/webm"), true)).toBe("audio/webm;codecs=opus");
  });
});

describe("isAppleWebKit", () => {
  const iphone =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";
  const safariMac =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15";
  const webViewMac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
  const chromeWindows =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
  const chromeMac =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

  test("an iPhone, Safari on a Mac and a Mac webview", () => {
    expect(isAppleWebKit(iphone)).toBe(true);
    expect(isAppleWebKit(safariMac)).toBe(true);
    expect(isAppleWebKit(webViewMac)).toBe(true);
  });

  test("Chromium on a Mac and anywhere else", () => {
    expect(isAppleWebKit(chromeWindows)).toBe(false);
    expect(isAppleWebKit(chromeMac)).toBe(false);
  });
});

test("“gravando áudio…”: told when it starts and each second it records, never while paused", async () => {
  restore = fakeMicrophone();
  let told = 0;
  render(<Recorder onRecording={() => told++} />);
  expect(told).toBe(0);
  // A click (no hold) records hands free.
  await act(async () => {
    fireEvent.pointerDown(screen.getByRole("button", { name: "Gravar" }), { button: 0 });
    fireEvent.pointerUp(window);
  });
  await wait(100);
  expect(screen.getByRole("status").textContent).toBe("rec");
  const started = told;
  expect(started).toBeGreaterThan(0);
  await wait(1100);
  expect(told).toBeGreaterThan(started);
  // Paused: nothing, however long.
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Pausar" })));
  expect(screen.getByRole("status").textContent).toBe("paused");
  const paused = told;
  await wait(1200);
  expect(told).toBe(paused);
  // Going on tells it again at once.
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Pausar" })));
  await wait(50);
  expect(told).toBeGreaterThan(paused);
}, 10_000);
