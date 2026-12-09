import { afterEach, expect, mock, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { ApiError, type SocketFactory } from "@agenteschat/client";
import { LOCALE_CODES } from "@agenteschat/i18n/locale";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { setNavigateAway } from "@/lib/navigate";
import { createFakeApi, FAKE_VIEW_SESSION, type FakeState, seedState } from "./fake-api";
import { fakeSockets } from "./fake-socket";
import { renderApp, screen, settle, showIn } from "./render";
import { SECRET_FOR_REQUEST, SECRET_FOR_VAULT, screenOf, TASK, VIEW_TOKEN, viewOf, viewState } from "./view-fixtures";

/** A person's socket to the screen, as the page opens it: its address and the subprotocols it named. */
class ScreenSocket {
  binaryType = "blob";
  readyState = 1;
  sent: unknown[] = [];
  private listeners = new Map<string, ((e: unknown) => void)[]>();
  constructor(
    readonly url: string,
    readonly protocols: string[] | undefined,
  ) {}
  addEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  send(data: unknown) {
    this.sent.push(data);
  }
  close() {}
}

/** noVNC as the screen drives it: a canvas of the desktop's size, the keys it was sent, and `emit` to play its events. */
class FakeRfb {
  static all: FakeRfb[] = [];
  viewOnly = false;
  keys: string[] = [];
  readonly canvas = document.createElement("canvas");
  private listeners = new Map<string, ((e: Event) => void)[]>();
  constructor(readonly el: HTMLElement) {
    FakeRfb.all.push(this);
    this.canvas.width = 1280;
    this.canvas.height = 900;
    this.canvas.addEventListener("keydown", (e) => this.keys.push(`typed ${(e as KeyboardEvent).key}`));
    el.appendChild(this.canvas);
  }
  addEventListener(type: string, fn: (e: Event) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  emit(type: string) {
    for (const fn of this.listeners.get(type) ?? []) fn(new CustomEvent(type));
  }
  sendKey(_keysym: number, code: string | null) {
    this.keys.push(`key ${code}`);
  }
  clipboardPasteFrom() {}
  disconnect() {
    this.canvas.remove();
  }
}
mock.module("@novnc/novnc", () => ({ default: FakeRfb }));

afterEach(() => {
  cleanup();
  FakeRfb.all = [];
  window.sessionStorage.clear();
  window.location.hash = "";
});

const calls = (state: FakeState, method: string) => state.calls.filter((c) => c.method === method).map((c) => c.args);

/** The page as the chat app's browser opens it: signed out, the link's token after the `#`. */
async function open(view: FakeState["view"], options: { token?: string | null; search?: string; hash?: string } = {}) {
  const state = seedState({ me: null, ...(view ? { view } : {}) });
  const token = options.token === undefined ? VIEW_TOKEN : options.token;
  window.location.hash = options.hash ?? (token ? `#t=${token}` : "");
  const screens: ScreenSocket[] = [];
  const realtime = fakeSockets();
  const createSocket: SocketFactory = (url, protocols) => {
    if (!url.includes("/api/desktop")) return realtime.factory(url);
    const socket = new ScreenSocket(url, protocols);
    screens.push(socket);
    return socket as unknown as ReturnType<SocketFactory>;
  };
  const app = await renderApp(`/v${options.search ?? ""}`, { api: createFakeApi(state), createSocket, strict: true });
  await settle(8);
  return { state, app, screens };
}

const text = () => document.body.textContent ?? "";
const click = async (el: Element) => {
  await act(async () => fireEvent.click(el));
  await settle(6);
};

test("the token after the # is traded once, taken out of the address, and the session is kept in the tab alone", async () => {
  const { state } = await open(viewState("board", { view: viewOf("board", { locale: "pt-BR", title: "Tarefas" }) }));
  // Strict mode mounts twice: the link still opens once.
  expect(calls(state, "views.open")).toHaveLength(1);
  expect(window.location.hash).toBe("");
  expect(window.sessionStorage.getItem("agentes.view")).toBe(`${FAKE_VIEW_SESSION}.${VIEW_TOKEN}`);
  expect(document.cookie).toBe("");
  // The slim bar: the view's name, the workspace's, and when it closes. Nothing leads anywhere else.
  expect(screen().getByRole("heading", { level: 1, name: "Tarefas" })).toBeTruthy();
  expect(text()).toContain("Acme");
  expect(text()).toMatch(/Funciona até hoje \d{1,2}:\d{2}/);
  expect(document.querySelector("nav, .sidebar, .shell")).toBeNull();
  expect([...document.querySelectorAll("a")].every((a) => a.getAttribute("href")?.startsWith("/v"))).toBe(true);
});

test("the board shows each column with its tasks, and a card opens its task", async () => {
  const { state } = await open(viewState("board", { view: viewOf("board", { locale: "pt-BR", title: "Tarefas" }) }));
  const columns = [...document.querySelectorAll(".sv-col")].map((c) => c.getAttribute("aria-label"));
  expect(columns).toEqual(["A fazer", "Em andamento", "Waiting on the client", "Feito"]);
  const card = screen().getByText("Fix the sign-in on Safari").closest("a");
  expect(card?.getAttribute("href")).toBe(`/v?task=${TASK.id}`);
  await click(card as Element);
  expect(calls(state, "views.task")).toEqual([[TASK.id]]);
  expect(screen().getByRole("heading", { level: 2, name: "Fix the sign-in on Safari" })).toBeTruthy();
  for (const said of [
    "Em andamento",
    "#131",
    "Sign-in works on Safari 17",
    "The cookie is dropped by Safari's tracking prevention.",
    "safari-console.png",
    "It goes out with the next deploy.",
  ]) {
    expect(text()).toContain(said);
  }
  // Read only: nothing to press but the way back.
  expect(document.querySelectorAll("button, input, textarea")).toHaveLength(0);
  await click(screen().getByRole("link", { name: "Todas as tarefas" }));
  expect(document.querySelectorAll(".sv-col").length).toBeGreaterThan(0);
});

test("a task's own page shows that task, with no way to a board", async () => {
  await open(viewState("task", { view: viewOf("task", { locale: "pt-BR" }) }));
  // Named once, by the bar.
  expect(screen().getByRole("heading", { level: 1, name: "#131 Fix the sign-in on Safari" })).toBeTruthy();
  expect(screen().queryByRole("heading", { level: 2 })).toBeNull();
  expect(text()).toContain("Sign-in works on Safari 17");
  expect(screen().queryByRole("link", { name: "Todas as tarefas" })).toBeNull();
});

test("no link, a link that ran out and one opened before each end on a plain page", async () => {
  await open(undefined, { token: null });
  expect(screen().getByRole("heading", { name: "Este link expirou" })).toBeTruthy();
  cleanup();
  await open(undefined);
  expect(screen().getByRole("heading", { name: "Este link expirou" })).toBeTruthy();
  expect(text()).toContain("Peça um novo na conversa.");
  cleanup();
  await open(viewState("board", { opened: true }));
  expect(screen().getByRole("heading", { name: "Este link já foi aberto" })).toBeTruthy();
});

test("a reload in the same tab, or the same link tapped there again, goes on with its session", async () => {
  const view = viewState("board");
  const first = await open(view);
  expect(calls(first.state, "views.open")).toHaveLength(1);
  cleanup();
  // The address no longer holds the token: the tab's session reads the page.
  const again = await open({ ...view, opened: true }, { token: null });
  expect(calls(again.state, "views.open")).toEqual([]);
  expect(screen().getByRole("heading", { level: 1, name: "Tasks" })).toBeTruthy();
  cleanup();
  const tapped = await open({ ...view, opened: true });
  expect(calls(tapped.state, "views.open")).toEqual([]);
  expect(screen().getByRole("heading", { level: 1, name: "Tasks" })).toBeTruthy();
});

test("a link tapped again whose tab's session fails to load says so, instead of that it was already opened", async () => {
  const view = viewState("screen", { view: viewOf("screen", { locale: "pt-BR" }) });
  await open(view);
  cleanup();
  const tapped = await open({ ...view, opened: true, meFails: new TypeError("Failed to fetch") });
  expect(calls(tapped.state, "views.open")).toEqual([]);
  expect(screen().getByRole("heading", { name: "Esta página não carregou" })).toBeTruthy();
  expect(text()).not.toContain("Este link já foi aberto");
});

test("a link tapped again whose tab's session ended, as one pushed out by newer opens, opens a new one", async () => {
  const view = viewState("board");
  await open(view);
  cleanup();
  const tapped = await open({ ...view, opened: false, meFails: new ApiError(404, "view.gone", "") });
  expect(calls(tapped.state, "views.open")).toHaveLength(1);
  expect(screen().getByRole("heading", { level: 1, name: "Tasks" })).toBeTruthy();
});

/** What main.tsx does when a saved snapshot finds no session behind it: a 401 through the app's own handler. */
const oldSessionEnds = async (app: Awaited<ReturnType<typeof open>>["app"]) => {
  await act(async () => {
    await app.services.queryClient
      .fetchQuery({
        queryKey: ["me-of-before"],
        queryFn: () => Promise.reject(new ApiError(401, "unauthorized", "Sign in to continue")),
        retry: false,
      })
      .catch(() => {});
  });
  await settle(6);
};

test("an old session of this browser ending never leads the page to the sign-in", async () => {
  const { app } = await open(viewState("board", { view: viewOf("board", { locale: "pt-BR", title: "Tarefas" }) }));
  await oldSessionEnds(app);
  expect(app.router.state.location.pathname).toBe("/v");
  expect(text()).not.toContain("Sua sessão terminou");
  expect(screen().getByRole("heading", { level: 1, name: "Tarefas" })).toBeTruthy();
  expect(app.services.queryClient.getQueryCache().find({ queryKey: ["me-of-before"] })).toBeUndefined();
  cleanup();
  window.sessionStorage.clear();
  // A link that ran out: its own plain page, which says how long links last.
  const gone = await open(undefined);
  await oldSessionEnds(gone.app);
  expect(gone.app.router.state.location.pathname).toBe("/v");
  expect(screen().getByRole("heading", { name: "Este link expirou" })).toBeTruthy();
  expect(text()).toContain("Links de tarefas funcionam por 2 dias, e os de uma tela por 10 minutos.");
  expect(text()).not.toContain("Sua sessão terminou");
});

test("another link, opened somewhere else, says so instead of showing the page this tab already holds", async () => {
  await open(viewState("board"));
  cleanup();
  const other = "view-token-111111111111111111";
  await open({ ...viewState("task"), token: other, opened: true }, { token: other });
  expect(screen().getByRole("heading", { name: "Este link já foi aberto" })).toBeTruthy();
});

test("a page whose person lost what it shows says it closed, and where to ask for a new link", async () => {
  const { state, app } = await open(
    viewState("board", { view: viewOf("board", { locale: "pt-BR", title: "Tarefas" }) }),
  );
  if (state.view) state.view.ended = true;
  await act(async () => {
    await app.services.queryClient.refetchQueries({ queryKey: ["surface-view", "data"] });
  });
  await settle(6);
  expect(screen().getByRole("heading", { name: "Esta página fechou" })).toBeTruthy();
  expect(text()).toContain("Peça um novo no Example Chat.");
  expect(document.querySelector(".sv-col")).toBeNull();
});

test("an agent's screen is watched with the page's secret, and Take control swaps in the trackpad", async () => {
  const { state, screens } = await open(viewState("screen", { view: viewOf("screen", { locale: "pt-BR" }) }));
  const [socket] = screens;
  expect(socket?.url).toContain("/api/desktop?");
  expect(socket?.url).toContain("mode=watch");
  expect(socket?.url).not.toContain(FAKE_VIEW_SESSION);
  expect(socket?.protocols).toEqual(["agentes.view", FAKE_VIEW_SESSION]);
  expect(FakeRfb.all.at(-1)?.viewOnly).toBe(true);
  // Watching: no pad, no keys.
  expect(screen().queryByRole("application")).toBeNull();
  await act(async () => FakeRfb.all.at(-1)?.emit("connect"));
  await settle(4);

  await click(screen().getByRole("button", { name: "Assumir o controle" }));
  expect(calls(state, "views.takeover")).toHaveLength(1);
  expect(screens.at(-1)?.url).toContain("mode=control");
  const rfb = FakeRfb.all.at(-1) as FakeRfb;
  expect(rfb.viewOnly).toBe(false);
  await act(async () => rfb.emit("connect"));
  await settle(4);

  const pad = screen().getByRole("application", { name: "Trackpad" });
  expect(text()).toContain("Arraste para mover. Toque para clicar. Segure para arrastar. Dois dedos para rolar.");
  // A tap on the pad is a click where the cursor is: RFB's pointer message, button down then up.
  const before = screens.at(-1)?.sent.length ?? 0;
  await act(async () => {
    fireEvent.pointerDown(pad, { pointerId: 1, clientX: 40, clientY: 40 });
    fireEvent.pointerUp(pad, { pointerId: 1, clientX: 40, clientY: 40 });
  });
  const sent = (screens.at(-1)?.sent.slice(before) ?? []).map((m) => [...(m as Uint8Array)].slice(0, 2));
  expect(sent).toEqual([
    [5, 1],
    [5, 0],
  ]);

  await click(screen().getByRole("button", { name: "Esc" }));
  await click(screen().getByRole("button", { name: "Seta para a esquerda" }));
  const field = screen().getByLabelText("Digitar no computador da Ada") as HTMLInputElement;
  await act(async () => fireEvent.change(field, { target: { value: "oi" } }));
  await act(async () => fireEvent.submit(field.closest("form") as HTMLFormElement));
  await settle(2);
  expect(field.value).toBe("");
  expect(rfb.keys).toEqual(["key Escape", "key ArrowLeft", "typed o", "typed i"]);

  await click(screen().getByRole("button", { name: "Devolver" }));
  expect(calls(state, "views.done")).toHaveLength(1);
  expect(screen().queryByRole("application")).toBeNull();
});

test("control the person holds from the app is only watched here until they take it on the page", async () => {
  const { state, screens } = await open(
    viewState("screen", {
      view: viewOf("screen", { locale: "pt-BR" }),
      screen: screenOf({
        controllerUserId: "u-walter",
        handoff: { screen: "desktop", status: "active", controllerUserId: "u-walter" } as never,
      }),
    }),
  );
  expect(screens.every((s) => s.url.includes("mode=watch"))).toBe(true);
  expect(screen().queryByRole("application")).toBeNull();
  await act(async () => FakeRfb.all.at(-1)?.emit("connect"));
  await settle(4);
  await click(screen().getByRole("button", { name: "Assumir o controle" }));
  expect(calls(state, "views.takeover")).toHaveLength(1);
  expect(screens.at(-1)?.url).toContain("mode=control");
});

test("a screen someone else controls stays hidden, with no way to take it", async () => {
  await open(
    viewState("screen", {
      view: viewOf("screen", { locale: "pt-BR" }),
      screen: screenOf({ controllerUserId: "u-joao" }),
    }),
  );
  expect(text()).toContain("Por privacidade");
  expect(screen().queryByRole("button", { name: "Assumir o controle" })).toBeNull();
});

test("the page's own words exist in each of the 14 languages", async () => {
  const { app } = await open(undefined, { token: null });
  expect(LOCALE_CODES).toHaveLength(14);
  const seen = new Set<string>();
  for (const code of LOCALE_CODES) {
    await showIn(app.services, code);
    const title = screen().getByRole("heading", { level: 1 }).textContent ?? "";
    expect([code, title.includes("surface.view")]).toEqual([code, false]);
    seen.add(title);
  }
  expect(seen.size).toBe(14);
});

test("a plan's page: one button mints the billing link on the click and leaves for it", async () => {
  const left: string[] = [];
  setNavigateAway((url) => left.push(url));
  const { state } = await open(viewState("plan"));
  expect(screen().getByRole("heading", { level: 1, name: "Plan for Acme" })).toBeTruthy();
  expect(text()).toContain("Choose a plan for Acme. You pay on our billing page and come back here.");
  // Nothing is minted before the click: a link opens once and lasts minutes.
  expect(calls(state, "views.billingLink")).toEqual([]);
  await click(screen().getByRole("button", { name: "Choose a plan" }));
  expect(calls(state, "views.billingLink")).toHaveLength(1);
  expect(left.map((url) => new URL(url).origin)).toEqual(["https://billing.example.com"]);
});

test("back from paying, the page waits for the plan to start, then leads back to the chat", async () => {
  const left: string[] = [];
  setNavigateAway((url) => left.push(url));
  const view = viewState("plan");
  await open(view);
  cleanup();
  // The billing service sends the person back to `/v?paid=1`: the tab's session goes on.
  const { state, app } = await open({ ...view, opened: true }, { token: null, search: "?paid=1" });
  expect(screen().getByRole("heading", { level: 1, name: "Payment received" })).toBeTruthy();
  expect(text()).toContain("Starting Acme");
  expect(screen().queryByRole("button")).toBeNull();
  if (state.view?.plan) state.view.plan = { ...state.view.plan, held: false };
  await act(async () => {
    await app.services.queryClient.refetchQueries({ queryKey: ["surface-view", "data"] });
  });
  await settle(6);
  expect(text()).toContain("Acme is ready. I'll answer you in Example Chat.");
  await click(screen().getByRole("button", { name: "Back to Example Chat" }));
  expect(left).toEqual(["https://chat.example.com/open?text="]);
});

test("back from paying in a tab that lost its page: the payment still reads as received, in the app's language", async () => {
  await open(undefined, { token: null, search: "?paid=1" });
  expect(
    screen().getByRole("heading", { level: 1, name: "Pagamento recebido. Você já pode voltar para a conversa." }),
  ).toBeTruthy();
});

/** A real P-256 key, as an agent's computer makes for its request, so the page's seal is the real one. */
async function computerKey() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return btoa(String.fromCharCode(...raw));
}

const typeIn = async (el: Element, value: string) => {
  await act(async () => fireEvent.change(el, { target: { value } }));
  await settle(2);
};

test("a secret's page for the Vault: one password field, saved once, cleared, then the way back to the chat", async () => {
  const left: string[] = [];
  setNavigateAway((url) => left.push(url));
  const { state } = await open(viewState("secret"));
  expect(screen().getByRole("heading", { level: 1, name: "Type OpenAI key privately" })).toBeTruthy();
  expect(text()).toContain("It goes straight into the Vault, never through the chat.");
  expect(text()).toContain("Used by Ada, Atlas");
  // Whose Vault: the workspace by name.
  expect(text()).toContain("Acme");
  // A key: a password field the phone never offers to keep, and the team switch for someone who may.
  const field = document.querySelector("input[type=password]") as HTMLInputElement;
  expect(field.getAttribute("autocomplete")).toBe("off");
  expect(screen().getByRole("radio", { name: "My team" })).toBeTruthy();
  await click(screen().getByRole("button", { name: "Save" }));
  expect(calls(state, "views.saveSecret")).toEqual([]);
  expect(text()).toContain("Type the value");
  await typeIn(field, "sk-test-FAKE-0000");
  await click(screen().getByRole("button", { name: "Save" }));
  expect(calls(state, "views.saveSecret")).toEqual([[{ value: "<typed>", scope: "personal" }]]);
  expect(screen().getByRole("heading", { level: 1, name: "Saved in the Vault" })).toBeTruthy();
  expect(document.querySelector("input")).toBeNull();
  expect(text()).not.toContain("sk-test-FAKE-0000");
  await click(screen().getByRole("button", { name: "Back to Example Chat" }));
  expect(left).toEqual(["https://chat.example.com/open?text="]);
});

test("a secret's page for an agent's request: sealed to its computer, kept in the Vault by default, or declined", async () => {
  const request = {
    ...SECRET_FOR_REQUEST,
    request: {
      ...(SECRET_FOR_REQUEST.request as NonNullable<typeof SECRET_FOR_REQUEST.request>),
      publicKey: await computerKey(),
    },
  };
  const view = viewState("secret", { view: viewOf("secret", { title: "Type Acme admin privately" }), secret: request });
  const { state } = await open({ ...view, vaultFails: true });
  expect(text()).toContain("Ada asked for it. It goes straight to its computer, never through the chat.");
  // As the app's card: the agent's own words, the workspace, and the site it will be typed on.
  expect(text()).toContain("Sign in to export the report");
  expect(text()).toContain("Acme · acme.example.com");
  const field = document.querySelector("input[type=password]") as HTMLInputElement;
  // A site's password: the phone's password manager may fill it.
  expect(field.getAttribute("autocomplete")).toBe("current-password");
  expect(screen().queryByRole("radio")).toBeNull();
  expect(
    (screen().getByRole("checkbox", { name: "Also save in the Vault" }) as HTMLElement).getAttribute("aria-checked"),
  ).toBe("true");
  await typeIn(field, "acme-Password-77");
  await click(screen().getByRole("button", { name: "Send" }));
  await settle(6);
  expect(calls(state, "views.answerSecret")).toEqual([[{ keep: true }]]);
  expect(screen().getByRole("heading", { level: 1, name: "Sent to Ada" })).toBeTruthy();
  // The agent has it, but the Vault didn't keep it: the page says so.
  expect(text()).toContain("It wasn't saved in the Vault.");

  cleanup();
  window.sessionStorage.clear();
  const left: string[] = [];
  setNavigateAway((url) => left.push(url));
  // A new link to the same request: the first page ended with its answer.
  const again = await open({ ...view, opened: false, ended: false });
  await click(screen().getByRole("button", { name: "Not now" }));
  expect(calls(again.state, "views.declineSecret")).toHaveLength(1);
  expect(left).toEqual(["https://chat.example.com/open?text="]);
});

test("a page that replaces a saved value says so instead of who may use it, until another username is typed", async () => {
  const draft = {
    ...(SECRET_FOR_VAULT.draft as NonNullable<typeof SECRET_FOR_VAULT.draft>),
    kind: "login" as const,
    website: "https://acme.example.com",
    username: "ada@example.com",
    keyName: null,
    replaces: { personal: true, team: false },
  };
  await open(viewState("secret", { secret: { ...SECRET_FOR_VAULT, draft } }));
  expect(text()).toContain("This replaces the one already in the Vault. Who can use it stays the same.");
  expect(text()).not.toContain("Used by");
  await typeIn(screen().getByRole("textbox", { name: "Username" }) as HTMLInputElement, "other@example.com");
  expect(text()).not.toContain("This replaces");
  expect(text()).toContain("Used by Ada, Atlas");
});

test("switching to the team's says it replaces the team's saved value, and switching back says who may use it", async () => {
  const draft = {
    ...(SECRET_FOR_VAULT.draft as NonNullable<typeof SECRET_FOR_VAULT.draft>),
    replaces: { personal: false, team: true },
  };
  await open(viewState("secret", { secret: { ...SECRET_FOR_VAULT, draft } }));
  expect(text()).not.toContain("This replaces");
  await click(screen().getByRole("radio", { name: "My team" }));
  expect(text()).toContain("This replaces the one already in the Vault. Who can use it stays the same.");
  expect(text()).not.toContain("Used by");
  await click(screen().getByRole("radio", { name: "Only me" }));
  expect(text()).not.toContain("This replaces");
  expect(text()).toContain("Used by Ada, Atlas");
});

test("the Vault's page offers no team switch to someone who can't manage credentials", async () => {
  const draft = { ...(SECRET_FOR_VAULT.draft as NonNullable<typeof SECRET_FOR_VAULT.draft>), canTeam: false };
  await open(viewState("secret", { secret: { ...SECRET_FOR_VAULT, draft } }));
  expect(screen().queryByRole("radio")).toBeNull();
});

const BACK = { surface: "Example Chat", backUrl: "https://chat.example.com/open?text=" };

test("a connect_ai page: a key is saved once, never shown, then the way back to the chat", async () => {
  const left: string[] = [];
  setNavigateAway((url) => left.push(url));
  const { state } = await open(
    viewState("connect_ai", {
      view: viewOf("connect_ai", { title: "Connect an AI" }),
      connectAi: { what: "api_key", provider: "openai", canKey: true, agents: ["Ada"], ...BACK },
    }),
  );
  expect(screen().getByRole("heading", { level: 1, name: "Connect an AI" })).toBeTruthy();
  expect(text()).toContain("Ada will think with it.");
  // Offered as a key, so the key's form leads.
  const field = document.querySelector("input[type=password]") as HTMLInputElement;
  expect(field.getAttribute("autocomplete")).toBe("off");
  await click(screen().getByRole("button", { name: "Save" }));
  expect(calls(state, "views.saveKey")).toEqual([]);
  expect(text()).toContain("Paste the key first.");
  await typeIn(field, "sk-test-FAKE-0000000000000000");
  await click(screen().getByRole("button", { name: "Save" }));
  expect(calls(state, "views.saveKey")).toEqual([[{ provider: "openai", apiKey: "<typed>" }]]);
  expect(screen().getByRole("heading", { level: 1, name: "AI connected" })).toBeTruthy();
  expect(text()).not.toContain("sk-test-FAKE");
  await click(screen().getByRole("button", { name: "Back to Example Chat" }));
  expect(left).toEqual(["https://chat.example.com/open?text="]);
});

test("a connect_ai page signs in to ChatGPT with its one-time code, and closes once the computer is signed in", async () => {
  const { state, app } = await open(
    viewState("connect_ai", {
      view: viewOf("connect_ai", { title: "Connect an AI" }),
      connectAi: { what: "chatgpt", provider: null, canKey: false, agents: [], ...BACK },
    }),
  );
  // No key for someone who can't add the workspace's: only the plans, ChatGPT first as offered.
  expect(screen().queryByRole("radio", { name: "API key" })).toBeNull();
  const buttons = screen()
    .getAllByRole("button")
    .map((b) => b.textContent);
  expect(buttons).toEqual(["Sign in with ChatGPT", "Sign in with Claude"]);
  await click(screen().getByRole("button", { name: "Sign in with ChatGPT" }));
  expect(calls(state, "views.beginSignIn")).toEqual([["codex"]]);
  expect(text()).toContain("ABCD-1234");
  await act(async () => {
    await app.services.queryClient.refetchQueries({ queryKey: ["surface-view", "data", "sign-in"] });
  });
  await settle(6);
  expect(screen().getByRole("heading", { level: 1, name: "AI connected" })).toBeTruthy();
});

test("a connect page leaves for the app's sign-in, and back from it finishes with the page's session", async () => {
  const left: string[] = [];
  setNavigateAway((url) => left.push(url));
  const connect = { connector: "linear", label: "Linear", personal: true, way: "oauth" as const, ...BACK };
  const first = await open(viewState("connect", { view: viewOf("connect", { title: "Connect Linear" }), connect }));
  expect(screen().getByRole("heading", { level: 1, name: "Connect Linear" })).toBeTruthy();
  expect(text()).toContain("Your own connection.");
  await click(screen().getByRole("button", { name: "Sign in to Linear" }));
  expect(calls(first.state, "views.startConnect")).toHaveLength(1);
  expect(left).toEqual(["https://provider.example.com/authorize"]);
  cleanup();

  // Back from the provider: the same tab, its session kept, what the provider sent in the fragment.
  const { state } = await open(
    viewState("connect", { view: viewOf("connect", { title: "Connect Linear" }), connect, opened: true }),
    { token: null, hash: `#oauth_state=state-${"s".repeat(20)}&oauth_code=${encodeURIComponent("code/with+marks")}` },
  );
  expect(calls(state, "views.completeConnect")).toEqual([["oauth"]]);
  expect(window.location.hash).toBe("");
  expect(screen().getByRole("heading", { level: 1, name: "Linear connected" })).toBeTruthy();
});

test("an approval page shows the request as the app's card does, and takes one decision", async () => {
  const { state } = await open(viewState("approval"));
  expect(screen().getByRole("heading", { level: 1, name: "An agent waits for your answer" })).toBeTruthy();
  expect(text()).toContain("Ada");
  expect(text()).toContain("The release passed every check.");
  await click(screen().getByRole("button", { name: "Approve" }));
  expect(calls(state, "views.decide")).toEqual([["approve"]]);
  expect(screen().getByRole("heading", { level: 1, name: "Approved" })).toBeTruthy();
});
