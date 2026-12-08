import { expect, test } from "bun:test";
import { mailDetail, mailHeadersCut, parseMailDetail, withoutReplyPrefix } from "../src";

test("a mail approval's detail reads back as the email it writes", () => {
  const preview = {
    from: "support@acme.com",
    to: ["ana@acme.com", "bia@acme.com"],
    cc: ["boss@acme.com"],
    bcc: [],
    subject: "Re: Question: a long one",
    body: "Hi Ana,\n\nThanks!\n\nSupport",
    original: { subject: "Question: a long one", from: "ana@acme.com" },
  };
  expect(parseMailDetail(mailDetail(preview))).toEqual(preview);
  expect(parseMailDetail(mailDetail({ ...preview, cc: [], original: null }))).toEqual({
    ...preview,
    cc: [],
    original: null,
  });
  // A sender nobody read stays unknown.
  expect(parseMailDetail(mailDetail({ ...preview, original: { subject: "Question", from: null } }))?.original).toEqual({
    subject: "Question",
    from: null,
  });
});

test("a detail whose recipients or subject were stored cut says so when read back", () => {
  const preview = {
    from: "a@acme.com",
    to: ["ana@acme.com"],
    cc: [],
    bcc: [],
    subject: "Hi",
    body: "",
    original: null,
  };
  const back = (p: typeof preview) => {
    const read = parseMailDetail(mailDetail(p));
    if (!read) throw new Error("not an email");
    return read;
  };
  const many = Array.from({ length: 40 }, (_, i) => `person-${i}@acme.com`);
  expect(mailHeadersCut(back(preview))).toBe(false);
  for (const field of ["to", "cc", "bcc"] as const) {
    const read = back({ ...preview, [field]: many });
    expect(read[field].length).toBeLessThan(many.length);
    expect(mailHeadersCut(read)).toBe(true);
  }
  expect(mailHeadersCut(back({ ...preview, subject: "word ".repeat(200) }))).toBe(true);
  // A long text is the caller's to cut, and never a header's.
  expect(mailHeadersCut(back({ ...preview, body: "word ".repeat(2000) }))).toBe(false);
});

test("other details aren't read as an email", () => {
  expect(parseMailDetail('{"body":"Hi","subject":"Hello"}')).toBeNull();
  expect(parseMailDetail("Moves the message to the trash of support@acme.com.")).toBeNull();
  expect(parseMailDetail("")).toBeNull();
});

test("the answered subject drops its reply prefixes", () => {
  expect(withoutReplyPrefix("Re: RE: Question")).toBe("Question");
  expect(withoutReplyPrefix("Fwd: Res: Pedido")).toBe("Pedido");
  expect(withoutReplyPrefix("Rental")).toBe("Rental");
});
