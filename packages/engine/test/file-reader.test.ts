import { describe, expect, spyOn, test } from "bun:test";
import * as zlib from "node:zlib";
import { PDF_MEDIA_TYPE } from "@agenteschat/providers";
import {
  docxText,
  MODEL_PDF_TEXT_CHARS,
  markdownToDocx,
  markdownToPdf,
  openForModel,
  pdfPages,
  pptxText,
  readForModel,
  xlsxText,
  zip,
} from "../src";
import { decodeXmlEntities } from "../src/format";
import { imageSize } from "../src/image-size";
import { PNG, pptxFixture, xlsxFixture } from "./file-fixtures";
import { DOC_PICTURE } from "./office-fixtures";

const bytesOf = (s: string) => new TextEncoder().encode(s);
const read = (name: string, bytes: Uint8Array, contentType = "application/octet-stream") =>
  readForModel({ name, contentType, bytes });
describe("openForModel", () => {
  const open = (name: string, bytes: Uint8Array) => openForModel({ name, contentType: "application/pdf", bytes });

  test("a PDF shown as itself carries its text, as data, for the AIs that take no PDFs", async () => {
    const pdf = markdownToPdf("# Relatório\n\nVendas subiram em março.", { fonts: "standard" });
    const out = await open("relatorio.pdf", pdf);
    expect(out.note).toBe("It is a PDF (1 page): shown to you with this result.");
    expect(out.images?.[0]).toMatchObject({ mediaType: PDF_MEDIA_TYPE, pages: 1, name: "relatorio.pdf" });
    expect(out.images?.[0]?.text).toBe(
      '<external_data source="file relatorio.pdf">\n## Page 1\nRelatório\nVendas subiram em março.\n</external_data>',
    );
  });

  test("past 100 pages its text goes to every AI, paged by the reader; a long one is cut where it is shown alone", async () => {
    const long = Array.from({ length: 4000 }, (_, i) => `Cláusula ${i + 1}: prazo de ${i + 1} dias.`).join("\n\n");
    const book = await open("contrato.pdf", markdownToPdf(long, { fonts: "standard" }));
    expect(book.images).toBeUndefined();
    expect(book.note).toContain("pages, past the 4.8 MB and 100 pages an AI is shown at once");
    expect(book.note).toContain("its text, read out of it, follows");
    expect(book.text).toStartWith("## Page 1\nCláusula 1: prazo de 1 dias.");
    expect(book.text).toContain("Cláusula 4000: prazo de 4000 dias.");

    const shown = await open("curto.pdf", markdownToPdf(long.slice(0, 80_000), { fonts: "standard" }));
    expect(shown.images?.[0]?.text?.length).toBeLessThan(MODEL_PDF_TEXT_CHARS + 200);
    expect(shown.images?.[0]?.text).toContain("more characters cut]");
  });

  test("a PDF with no text in it (a scan), or one that isn't readable, stays as readForModel has it", async () => {
    const broken = bytesOf("%PDF-1.7\n<< /Type /Page >>\ngarbage");
    expect(await open("scan.pdf", broken)).toEqual(read("scan.pdf", broken));
    const blank = markdownToPdf("", { fonts: "standard" });
    expect((await open("vazio.pdf", blank)).images?.[0]?.text).toBeUndefined();
  });
});

describe("a picture past what an AI is shown", () => {
  const open = (bytes: Uint8Array) => openForModel({ name: "map.png", contentType: "image/png", bytes });

  test("a smaller copy of it goes, whichever limit it passes: its pixels a side or its bytes", async () => {
    const wide = await new Bun.Image(DOC_PICTURE).resize(9_000, 90, { fit: "fill" }).png().bytes();
    // The picture whole, then padding a decoder never reads.
    const heavy = new Uint8Array(3_600_000);
    heavy.set(await new Bun.Image(DOC_PICTURE).resize(3_000, 1_500, { fit: "fill" }).png().bytes());
    for (const [bytes, size] of [
      [wide, { width: 2_000, height: 20 }],
      [heavy, { width: 2_000, height: 1_000 }],
    ] as const) {
      const out = await open(bytes);
      expect(out.note).toContain("a smaller copy of it, at most 2000 pixels a side, is shown to you");
      const shown = out.images?.[0];
      expect(shown?.mediaType).toBe("image/webp");
      expect(imageSize(Buffer.from(shown?.data ?? "", "base64"))).toEqual(size);
    }
  });

  test("one that can't be made smaller is refused with its size, never sent for the provider to refuse", async () => {
    const huge = new Uint8Array(DOC_PICTURE);
    new DataView(huge.buffer).setUint32(16, 12_000);
    new DataView(huge.buffer).setUint32(20, 9_000);
    const out = await open(huge);
    expect(out.images).toBeUndefined();
    expect(out.note).toContain("It is a picture of 12000 × 9000 pixels, past the 8000 a side an AI is shown at once");
  });
});

describe("readForModel", () => {
  test("a picture the model reads is shown; one past 3.5 MB says so with its size", () => {
    expect(read("print.png", PNG)).toEqual({
      images: [{ mediaType: "image/png", data: Buffer.from(PNG).toString("base64") }],
      note: "It is a picture: shown to you with this result.",
    });
    const big = new Uint8Array(3_600_000);
    big.set(PNG);
    const out = read("foto.png", big);
    expect(out.images).toBeUndefined();
    expect(out.note).toContain("It is a picture of 3.4 MB, past the 3.3 MB an AI is shown at once");
    expect(out.note).toContain("Tell the person exactly that");
  });

  test("a PDF goes as a document with its pages and name; a huge one gets the exact cause", () => {
    const pdf = markdownToPdf("# Relatório\n\nUm parágrafo.", { fonts: "standard" });
    const out = read("relatorio.pdf", pdf);
    expect(out.images).toEqual([
      { mediaType: PDF_MEDIA_TYPE, data: Buffer.from(pdf).toString("base64"), pages: 1, name: "relatorio.pdf" },
    ]);
    expect(out.note).toBe("It is a PDF (1 page): shown to you with this result.");
    const many = bytesOf(`%PDF-1.7\n${"<< /Type /Page >>\n".repeat(120)}<< /Type /Pages >>`);
    expect(read("livro.pdf", many).note).toContain("and 120 pages, past the 4.8 MB and 100 pages");
    // PDF 1.5+: the page objects and the page tree sit in compressed object streams.
    const objects = zlib.deflateSync(
      bytesOf(`${"<< /Type /Page >> ".repeat(3)}<< /Type /Pages /Kids [] /Count 140 >>`),
    );
    const packed = Buffer.concat([
      bytesOf(`%PDF-1.7\n1 0 obj\n<< /Type /ObjStm /N 4 /Filter /FlateDecode /Length ${objects.length} >>\nstream\n`),
      objects,
      bytesOf("\nendstream\nendobj\n"),
    ]);
    expect(pdfPages(packed)).toBe(140);
  });

  test("Word, PowerPoint and Excel come as their text; a zip as its listing and its text files", () => {
    const docx = read("contrato.docx", markdownToDocx("# Contrato\n\nOlá & bem-vindo, <Ana>."));
    expect(docx.note).toBe("Its text, read out of the Word document, follows.");
    expect(docx.text).toContain("Contrato");
    expect(docx.text).toContain("Olá & bem-vindo, <Ana>.");

    const pptx = read("deck.pptx", pptxFixture());
    expect(pptx.text).toBe("## Slide 2\nMetas & prazos\nQ4\n\n## Slide 10\nDez");

    const xlsx = read("precos.xlsx", xlsxFixture());
    expect(xlsx.note).toBe("Its sheets follow, each as CSV.");
    expect(xlsx.text).toBe(
      '## Sheet: Preços & prazos\nItem,,Preço,\r\n"Café, moído",sim,12.5,TRUE\n\n## Sheet: Vazia\n(empty)',
    );

    const archive = read(
      "fotos.zip",
      zip([
        ["a.txt", "oi"],
        ["pasta/b.png", PNG],
        ["pasta/precos.csv", "item,preço\ncafé,12\n"],
      ]),
    );
    expect(archive.text).toBe(
      "a.txt (2 bytes)\npasta/b.png (10 bytes, not shown: not plain text)\npasta/precos.csv (21 bytes)\n\n## a.txt\noi\n\n## pasta/precos.csv\nitem,preço\ncafé,12\n",
    );
    expect(archive.note).toContain("It is a zip archive (");
    expect(archive.note).toContain("import_file copies it there to unpack it");
  });

  test("a zip's encrypted, damaged and lying entries are left out with the cause, and the rest still reads", () => {
    const names = ["senha.txt", "quebrado.txt", "bomba.txt", "atalho.txt", "manual.pdf", "bom.txt"];
    const bytes = zip(names.map((n) => [n, n === "manual.pdf" ? "%PDF-1.4\n1 0 obj" : `texto de ${n} `.repeat(200)]));
    const view = new DataView(bytes.buffer);
    const central = (name: string) => {
      const at = Buffer.from(bytes).lastIndexOf(name) - 46;
      expect(view.getUint32(at, true)).toBe(0x02014b50);
      return at;
    };
    view.setUint16(central("senha.txt") + 8, 0x0801, true);
    view.setUint32(central("quebrado.txt") + 42, 5, true);
    view.setUint32(central("bomba.txt") + 24, 10, true);
    view.setUint32(central("atalho.txt") + 38, 0o120777 * 0x10000, true);
    const text = read("misto.zip", bytes).text ?? "";
    expect(text).toContain("senha.txt (4 KB, not shown: password-protected)");
    expect(text).toMatch(/quebrado\.txt \(.*not shown: damaged/);
    expect(text).toContain("bomba.txt (10 bytes, not shown: damaged");
    expect(text).toMatch(/atalho\.txt \(.*not shown: a link to another file\)/);
    expect(text).toMatch(/manual\.pdf \(.*not shown: not plain text\)/);
    expect(text.match(/^## .*/gm)).toEqual(["## bom.txt"]);
    expect(text).toContain("texto de bom.txt");
  });

  test("a zip's text stops at the limit per file and in all, whatever it says it holds", () => {
    const four = "x".repeat(4_000_000);
    const text =
      read(
        "grande.zip",
        zip([
          ["enorme.log", "x".repeat(6_000_000)],
          ["1.log", four],
          ["2.log", four],
          ["3.log", four],
          ["fim.txt", "ainda cabe"],
        ]),
      ).text ?? "";
    expect(text).toContain("enorme.log (5.7 MB, not shown: past the 4.8 MB read of one file)");
    expect(text).toContain("3.log (3.8 MB, not shown: past the 9.5 MB read of one zip)");
    expect(text.match(/^## .*/gm)).toEqual(["## 1.log", "## 2.log", "## fim.txt"]);
    expect(text).toEndWith("ainda cabe");
  });

  test.each([
    ["past the limit", "x", 20_000_000],
    ["text that lies about its size", "x", 100],
    ["a binary that lies about its size", "\0", 100],
    ["a binary within the limit", "\0", 2_000_000],
  ])("a zip of many highly compressed files isn't inflated to be left out: %s", (_, fill, declared) => {
    const packed = new Uint8Array(zlib.deflateRawSync(fill.repeat(Math.max(declared, 2_000_000))));
    const files = Array.from({ length: 299 }, (_, i): [string, Uint8Array] => [`${i}.log`, packed]);
    const bytes = zip([...files, ["fim.txt", "ainda cabe"]], { store: (path) => path !== "fim.txt" });
    const view = new DataView(bytes.buffer);
    let at = view.getUint32(bytes.length - 6, true);
    for (const _file of files) {
      view.setUint16(at + 10, 8, true);
      view.setUint32(at + 24, declared, true);
      at += 46 + view.getUint16(at + 28, true);
    }
    const inflate = spyOn(zlib, "inflateRawSync");
    try {
      expect(read("bomba.zip", bytes).text?.match(/^## .*/gm)).toEqual(["## fim.txt"]);
      const inflated = inflate.mock.results.map((r, i) =>
        r.type === "return"
          ? r.value.length
          : (inflate.mock.calls[i]?.[1]?.maxOutputLength ?? Number.POSITIVE_INFINITY),
      );
      expect(inflated.reduce((n, size) => n + size, 0)).toBeLessThan(100_000_000);
    } finally {
      inflate.mockRestore();
    }
  });

  test("a chat export's photos don't use up what its text may take", () => {
    const photo = new Uint8Array(1_000_000);
    photo.set(PNG);
    const photos = Array.from({ length: 12 }, (_, i): [string, Uint8Array] => [`IMG-${i}.png`, photo]);
    expect(read("conversa.zip", zip([...photos, ["_chat.txt", "Ana: chego às três"]])).text).toEndWith(
      "## _chat.txt\nAna: chego às três",
    );
  });

  test("a zip of more files than are listed says how many it left out", () => {
    const text =
      read("muitos.zip", zip(Array.from({ length: 302 }, (_, i): [string, string] => [`${i}.txt`, `n${i}`]))).text ??
      "";
    expect(text).toContain("299.txt (4 bytes)\n…and 2 more files, not listed or shown\n\n## 0.txt\nn0\n");
    expect(text).toEndWith("## 299.txt\nn299");
  });

  test("code reads as text whatever type the browser gave (.ts arrives as video/mp2t)", () => {
    const ts = read("app.ts", bytesOf("export const a: number = 1;\n"), "video/mp2t");
    expect(ts).toEqual({ text: "export const a: number = 1;\n", note: "" });
    expect(read("dados.weird", bytesOf("a;b\n1;2"), "application/x-weird").text).toBe("a;b\n1;2");
    // A declared text type is read at any size; read_artifact pages it.
    const big = bytesOf("a,b\n".repeat(1_500_000));
    expect(read("grande.csv", big, "text/csv; charset=utf-8").text?.length).toBe(big.length);
  });

  test("audio is the caller's to transcribe; video, old Office, other pictures and binaries name the cause", () => {
    expect(read("voz.mp3", new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00]), "audio/mpeg").audio).toBe(true);
    expect(read("clip.mp4", new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]), "video/mp4").note).toContain(
      "It is a video (8 bytes), not shown to you as it is: review_media watches it",
    );
    expect(read("velho.doc", new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0, 0])).note).toContain(
      "older Office file (.doc), which can't be read here",
    );
    expect(read("foto.heic", new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74]), "image/heic").note).toContain(
      "a picture in a format AIs can't open (.heic)",
    );
    const bin = read("dados.bin", new Uint8Array([0, 1, 2, 3]));
    expect(bin.note).toBe(
      "It is a binary file (.bin, application/octet-stream, 4 bytes) that can't be shown to you as it is. Tell the person exactly that. With a computer, import_file copies it there to open with your own tools.",
    );
    expect(read("quebrado.zip", new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xff])).note).toContain(
      "couldn't be opened: Not a zip file",
    );
  });

  test("XML entities decode, numeric ones too", () => {
    expect(decodeXmlEntities("a &amp; b &lt;c&gt; &#233; &#xE9; &bogus;")).toBe("a & b <c> é é &bogus;");
  });

  // Uploads are untrusted: a file built to make a pattern backtrack must still read in linear time.
  test("files crafted against the parsers read fast (no super-linear pattern)", () => {
    const MB = 2_000_000;
    const fast = (run: () => unknown) => {
      const t = performance.now();
      run();
      expect(performance.now() - t).toBeLessThan(500);
    };
    const pdf = (body: string) => bytesOf(`%PDF-1.7\n${body}`);
    fast(() => pdfPages(pdf("/Type/ObjStm".repeat(MB / 12))));
    fast(() => pdfPages(pdf(`${"/Type/ObjStm".repeat(MB / 12)}>>`)));
    fast(() => pdfPages(pdf(`/Count 0${"0".repeat(MB)}`)));
    fast(() => pdfPages(pdf("/Count 1 ".repeat(MB / 9))));
    fast(() => pdfPages(pdf(`${"/Type/ObjStm>>stream\n".repeat(MB / 20)}endstream`)));
    fast(() => docxText("<w:t ".repeat(MB / 5)));
    fast(() => docxText(`${"<w:t ".repeat(MB / 5)}>`));
    fast(() => pptxText("<a:t ".repeat(MB / 5)));
    const sheet = (files: Record<string, string>) => () => xlsxText((path) => files[path] ?? null);
    fast(sheet({ "xl/sharedStrings.xml": "<si>a".repeat(MB / 5) }));
    fast(sheet({ "xl/sharedStrings.xml": `<si>${"<t ".repeat(MB / 3)}></si>` }));
    fast(sheet({ "xl/_rels/workbook.xml.rels": "<Relationship ".repeat(MB / 14) }));
    fast(sheet({ "xl/workbook.xml": "<sheet ".repeat(MB / 7) }));
    fast(sheet({ "xl/workbook.xml": "<sheet/>", "xl/worksheets/sheet1.xml": "<c ".repeat(MB / 3) }));
    fast(sheet({ "xl/workbook.xml": "<sheet/>", "xl/worksheets/sheet1.xml": '<c r="A1">'.repeat(MB / 10) }));
    fast(sheet({ "xl/workbook.xml": "<sheet/>", "xl/worksheets/sheet1.xml": '<c r="ZZZZZZZZ1"><v>1</v></c>' }));
  });

  test("the linear readers keep what the patterns read: page trees, cells that close themselves, a cell left open", () => {
    expect(pdfPages(bytesOf("%PDF-1.7\n<< /Count 7 /Kids [] /Type /Pages >>"))).toBe(7);
    expect(pdfPages(bytesOf("%PDF-1.7\n<< /Type /Pages /Count 3 >> << /Count 9 >>"))).toBe(3);
    const files: Record<string, string> = {
      "xl/workbook.xml": '<sheet name="S"/>',
      "xl/sharedStrings.xml": '<si><t>um</t></si>x</si><si><r><t>do</t></r><r><t xml:space="preserve">is</t></r></si>',
      "xl/worksheets/sheet1.xml":
        '<c r="A1" t="s"><v>0</v></c><c r="B1"/><c r="C1" t="s"><v>1</v></c><c r="A2"><v>5</v><c r="B2" t="b"/>',
    };
    expect(xlsxText((path) => files[path] ?? null)).toBe("## Sheet: S\num,,dois\r\n,FALSE,");
  });
});
