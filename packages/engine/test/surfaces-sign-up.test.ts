import { afterEach, beforeEach, expect, test } from "bun:test";
import { createMemoryRateLimiter, type RateLimiter } from "@agenteschat/adapters";
import { eq, like, schema } from "@agenteschat/db";
import {
  ACCOUNTS_PER_SENDER,
  activeLinkOf,
  claimLink,
  confirmLink,
  confirmSignUp,
  createOrganization,
  LINK_REQUESTS_PER_DAY,
  mintLinkCode,
  requestLink,
  SIGN_UP_TRIES_PER_SENDER,
  type SignupPolicy,
  setSurface,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

/** A new account from the surface's own form (ADR 0187 §11): the emailed code, and what typing it makes. */

const SURFACE = {
  id: "example chat",
  name: "Example Chat",
  openUrl: "https://chat.example.com/open?text={text}",
  only: null,
};
const SENDER = "sender-6006";
const NEW = "nova@example.com";
const OPEN: SignupPolicy = { allowSignup: true, ownerByLink: false };
const { users, surfaceLinks, verifications, outbox } = schema;

let f: Fixture;
let rateLimiter: RateLimiter;

beforeEach(async () => {
  f = await setup({ rightHand: true });
  rateLimiter = createMemoryRateLimiter();
  setSurface(SURFACE);
});
afterEach(async () => {
  setSurface(null);
  await f.close();
});

const base = () => ({ db: f.db, pubsub: f.pubsub, rateLimiter, publicUrl: "https://app.example.com" });
const sender = (externalId: string) => ({ externalId, display: "+1 555 0100", profileName: "Nova Lima" });
const ask = (email = NEW, externalId = SENDER, signUp: SignupPolicy = OPEN, locale = "pt-PT") =>
  requestLink({ ...base(), signUp }, { ...sender(externalId), email, locale });
/** The right answers of a server: the account written as its sign-up does, and a workspace by the onboarding's rules. */
const type = (
  code: string,
  email = NEW,
  externalId = SENDER,
  options: { signUp?: SignupPolicy; hold?: boolean } = {},
) =>
  confirmSignUp(
    {
      ...base(),
      signUp: {
        policy: options.signUp ?? OPEN,
        createAccount: async (input) => {
          const id = crypto.randomUUID();
          const [made] = await f.db
            .insert(users)
            .values({ id, ...input, emailVerified: true })
            .onConflictDoNothing({ target: users.email })
            .returning();
          return made?.id ?? null;
        },
        createWorkspace: async (userId, name) =>
          (await createOrganization(f.db, userId, { name }, { holdForPayment: options.hold, onboarding: true }))
            .organization,
      },
    },
    { ...sender(externalId), email, code, locale: "pt-PT" },
  );

const codeEmails = async () =>
  (await f.db.select().from(outbox).where(eq(outbox.kind, "email.send")))
    .map((j) => j.payload as { to: string[]; template: Record<string, unknown> & { kind: string; code: string } })
    .filter((p) => p.template.kind === "surface_code");
const lastCode = async () => (await codeEmails()).at(-1)?.template.code ?? "";
const codeRows = () => f.db.select().from(verifications).where(like(verifications.identifier, "surface-code:%"));
const account = async (email = NEW) => (await f.db.select().from(users).where(eq(users.email, email)))[0];
const wrong = (code: string) => (code === "000000" ? "000001" : "000000");
const errorOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

test("a new address gets a code, with the answer every address gets, and the right code makes a linked account", async () => {
  const asked = await ask(" Nova@Example.com ");
  expect(asked).toMatchObject({ link: null, mailed: true });
  expect(asked.digits).toMatch(/^[1-9]\d$/);
  const [sent, ...more] = await codeEmails();
  expect(more).toEqual([]);
  expect(sent?.to).toEqual([NEW]);
  expect(sent?.template).toMatchObject({ surface: "Example Chat", display: "+1 555 0100", locale: "pt-BR" });
  const code = await lastCode();
  expect(code).toMatch(/^\d{6}$/);
  // Neither the address nor the code is kept beside it.
  expect(JSON.stringify(await codeRows())).not.toMatch(new RegExp(`${NEW}|${code}`));
  expect(await account()).toBeUndefined();

  const made = await type(`${code.slice(0, 3)} ${code.slice(3)}`, "NOVA@example.com");
  expect(made).toMatchObject({ orgName: "Nova", locale: "pt-BR", ready: true, accounts: 1, account: null });
  const user = await account();
  expect(user).toMatchObject({ name: "Nova Lima", emailVerified: true, locale: "pt-BR" });
  expect(made.link).toMatchObject({ userId: user?.id, status: "active", externalId: SENDER });
  expect((await activeLinkOf(f.db, user?.id ?? ""))?.chosenAt).not.toBeNull();
  // The call's own answer says it: nothing is queued for the service to say again. The account gets the undo by email.
  expect(await f.db.select().from(schema.surfaceDeliveries)).toEqual([]);
  const kinds = (await f.db.select().from(outbox)).map((j) => (j.payload.template as { kind?: string })?.kind);
  expect(kinds).toContain("surface_linked");
  // Used once.
  expect(await errorOf(type(code))).toBe("surface.code_gone");
});

test("while a new workspace waits for its plan the account is made and linked, and the answer says it isn't ready", async () => {
  await ask();
  const made = await type(await lastCode(), NEW, SENDER, { hold: true });
  expect(made.ready).toBe(false);
  expect((await activeLinkOf(f.db, made.link.userId))?.orgId).toBe(made.link.orgId);
});

test("every refusal reads the same, and nothing is made: wrong, another sender's, another address, expired, out of tries", async () => {
  await ask();
  const code = await lastCode();
  expect(await errorOf(type(wrong(code)))).toBe("surface.code_gone");
  expect(await errorOf(type(code, NEW, "sender-other"))).toBe("surface.code_gone");
  expect(await errorOf(type(code, "never-asked@example.com"))).toBe("surface.code_gone");
  expect(await errorOf(type(code, f.owner.email))).toBe("surface.code_gone");
  // Four more wrong ones end it, and then the right one is as wrong.
  for (let i = 0; i < 4; i++) expect(await errorOf(type(wrong(code)))).toBe("surface.code_gone");
  expect(await errorOf(type(code))).toBe("surface.code_gone");

  await ask("outra@example.com", "sender-late");
  const late = await lastCode();
  await f.db.update(verifications).set({ expiresAt: new Date(Date.now() - 1000) });
  expect(await errorOf(type(late, "outra@example.com", "sender-late"))).toBe("surface.code_gone");
  expect(await account()).toBeUndefined();
  expect(await account("outra@example.com")).toBeUndefined();
  expect(await f.db.select().from(surfaceLinks)).toEqual([]);
});

test("sign-up closed, by invitation, held, not on the list, or a server without email: answered as ever, no code", async () => {
  const closed: SignupPolicy = { allowSignup: false, ownerByLink: false };
  expect(await ask(NEW, "s1", closed)).toMatchObject({ link: null, mailed: false });
  await f.db.insert(schema.organizationInvitations).values({
    orgId: f.org.id,
    email: "convidada@example.com",
    role: "member",
    tokenHash: "fake-hash",
    invitedByUserId: f.owner.id,
    expiresAt: new Date(Date.now() + 60_000),
  });
  expect(await ask("convidada@example.com", "s2", closed)).toMatchObject({ link: null, mailed: false });
  setSurface({ ...SURFACE, only: [f.owner.email] as unknown as null });
  expect(await ask(NEW, "s3")).toMatchObject({ link: null, mailed: false });
  setSurface(SURFACE);
  const noEmail = { ...base(), publicUrl: null, signUp: OPEN };
  expect(await requestLink(noEmail, { ...sender("s4"), email: NEW })).toMatchObject({ link: null, mailed: false });
  expect(await ask("not an address", "s5")).toMatchObject({ link: null, mailed: false });
  expect(await codeEmails()).toEqual([]);

  // Closed between the email and the code: the right code makes nothing.
  await ask();
  expect(await errorOf(type(await lastCode(), NEW, SENDER, { signUp: closed }))).toBe("surface.code_gone");
  expect(await account()).toBeUndefined();
});

test("an address that has an account by the time the code is typed keeps it: nothing is made or linked", async () => {
  await ask();
  await f.db.insert(users).values({ id: "taken-meanwhile", name: "Someone", email: NEW });
  expect(await errorOf(type(await lastCode()))).toBe("surface.code_gone");
  expect(await account()).toMatchObject({ id: "taken-meanwhile", emailVerified: false });
  expect(await f.db.select().from(surfaceLinks)).toEqual([]);
  // From now on it is asked as any account's address: a request to confirm in the app, never a code.
  expect((await ask(f.owner.email, "sender-known")).link).toMatchObject({ userId: f.owner.id, status: "pending" });
  expect(await codeEmails()).toHaveLength(1);
});

test("limits: a minute between two codes, 3 emails a day for a mailbox however it is spelled, 10 typed codes an hour", async () => {
  await ask();
  expect(await ask()).toMatchObject({ mailed: false });
  // The code just sent still works, and the ask that sent none took none of the day's emails.
  expect(await codeRows()).toHaveLength(1);
  for (let i = 0; i < LINK_REQUESTS_PER_DAY.limit - 1; i++) {
    expect(await ask(`nova+${i}@example.com`, `s-${i}`)).toMatchObject({ mailed: true });
  }
  expect(await ask("nova+x@example.com", "s-x")).toMatchObject({ mailed: false });
  for (let i = 0; i < SIGN_UP_TRIES_PER_SENDER.limit; i++) {
    expect(await errorOf(type("000000", "x@example.com", "guesser"))).toBe("surface.code_gone");
  }
  expect(await errorOf(type("000000", "x@example.com", "guesser"))).toBe("surface.claim_limit");
});

test("beside another account: the sender stays where they were, that account hears of it, and five is the most", async () => {
  const { code } = await mintLinkCode(f.db, f.owner.id, f.org.id);
  const { link } = await claimLink(base(), { ...sender(SENDER), code });
  await confirmLink(base(), f.owner.id, link.id);
  await ask();
  const made = await type(await lastCode());
  expect(made).toMatchObject({ accounts: 2, account: { email: "n•••@example.com", current: false } });
  const shared = (await f.db.select().from(schema.messages)).filter((m) => m.meta.bodyCode === "surfaceShared");
  expect(shared.map((m) => m.meta.forUserId)).toEqual([f.owner.id]);

  await ask("outra@example.com");
  const waiting = await lastCode();
  for (let i = 2; i < ACCOUNTS_PER_SENDER; i++) {
    const member = await addMember(f.db, f.org.id, "member", `m${i}`);
    await f.db.insert(surfaceLinks).values({
      userId: member.id,
      surface: SURFACE.id,
      externalId: SENDER,
      status: "active",
      orgId: f.org.id,
    });
  }
  expect(await errorOf(type(waiting, "outra@example.com"))).toBe("surface.accounts_full");
  expect(await account("outra@example.com")).toBeUndefined();
  expect(await codeRows()).toHaveLength(1);
});

test("a failure while making the account is rethrown without the address", async () => {
  await ask();
  const failing = confirmSignUp(
    {
      ...base(),
      signUp: {
        policy: OPEN,
        createAccount: () => Promise.reject(new Error(`insert failed for ${NEW}`)),
        createWorkspace: () => Promise.reject(new Error("unused")),
      },
    },
    { ...sender(SENDER), email: NEW, code: await lastCode() },
  );
  expect(await errorOf(failing)).toBe("Error: account not made from the surface (Error)");
});
