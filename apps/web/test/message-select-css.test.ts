import { describe, expect, test } from "bun:test";

const ROOT = new URL("../../../", import.meta.url).pathname;

/** Each rule's selectors and its `user-select`, comments left out. */
async function userSelect(path: string) {
  const css = (await Bun.file(ROOT + path).text()).replace(/\/\*[\s\S]*?\*\//g, "");
  const out = new Map<string, string>();
  for (const [, list = "", body = ""] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const value = /(?:^|;)\s*user-select\s*:\s*([a-z]+)/.exec(body)?.[1];
    if (!value) continue;
    for (const selector of list.split(",")) out.set(selector.trim(), value);
  }
  return out;
}

describe("copying a message gives its text, never blank lines after it", () => {
  test("the row's chrome selects nothing; its text and its cards' text still select", async () => {
    const rules = await userSelect("packages/ui/src/styles/components.css");
    for (const selector of [
      ".ac-msg__head",
      ".ac-msg__foot",
      ".ac-msg__actions",
      ".ac-msg .ac-visually-hidden",
      ".ac-msg .ac-reacts",
      ".ac-msg .ac-receipt",
      ".ac-msg .ac-btn",
      ".ac-msg .ac-tools__head",
    ])
      expect([selector, rules.get(selector)]).toEqual([selector, "none"]);
    // A routine's report, a consulted agent's answer, a failure's reason: real text inside the row, copyable.
    for (const selector of [".ac-msg", ".ac-msg__body", ".ac-msg__text", ".ac-msg__error", ".cn-report"])
      expect([selector, rules.get(selector)]).toEqual([selector, undefined]);
  });

  test("a code or table card's label is the card's chrome, not its text", async () => {
    const rules = await userSelect("apps/web/src/layout.css");
    for (const selector of [".code-card__lang", ".table-card__label"])
      expect([selector, rules.get(selector)]).toEqual([selector, "none"]);
  });
});

/** Each rule's selectors and its declarations, comments left out. */
async function declarations(path: string) {
  const css = (await Bun.file(ROOT + path).text()).replace(/\/\*[\s\S]*?\*\//g, "");
  const out = new Map<string, string>();
  for (const [, list = "", body = ""] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g))
    for (const selector of list.split(",")) out.set(selector.trim(), `${out.get(selector.trim()) ?? ""}${body}`);
  return out;
}

describe("WebKit highlights a message's words, not the room around them", () => {
  test("its bubble, each block and a code block's scroller are transformed, which WebKit fills no selection gaps in", async () => {
    const kit = await declarations("packages/ui/src/styles/components.css");
    const app = await declarations("apps/web/src/layout.css");
    expect(kit.get(".ac-msg__text")).toContain("transform: translate(0)");
    expect(app.get(".md--message > *")).toContain("transform: translate(0)");
    expect(app.get(".md--message .code-card__code")).toContain("transform: translate(0)");
  });

  test("the time's room on the last line is a float, so a point under the line maps to its last word", async () => {
    const looks = await declarations("apps/web/src/chat/looks.css");
    const spacer = looks.get(
      '.ac-msg[data-look="bubbles"]:not(.ac-msg--streaming) .ac-msg__text .md > p:last-child::after',
    );
    expect(spacer).toContain("float: right");
    expect(spacer).not.toContain("inline-block");
  });
});
