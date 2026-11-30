import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_CHAT_FILE_BYTES, readChatFile } from "../../src/factory/chat-files.js";
import { chatCacheDirs } from "../../src/hermes/cache.js";

// Written as code points, so the file stays ASCII.
const ACCENTED = `caf${String.fromCodePoint(0xe9)} ${String.fromCodePoint(0x2713)}`;
const BOM = String.fromCodePoint(0xfeff);

let dir: string;
let documents: string;
let roots: string[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "chat-files-"));
  roots = chatCacheDirs(join(dir, "profile"));
  documents = join(dir, "profile", "cache", "documents");
  await mkdir(documents, { recursive: true });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function sent(name: string, data: string | Buffer): Promise<string> {
  const path = join(documents, name);
  await writeFile(path, data);
  return path;
}

describe("readChatFile", () => {
  it("gives the text of a CSV, a log, and a text file a person sent", async () => {
    const csv = "name,merges\nana,3\nbo,5\n";
    expect(await readChatFile(await sent("stats.csv", csv), roots)).toEqual({
      file: "stats.csv",
      bytes: Buffer.byteLength(csv),
      lines: 3,
      text: csv,
    });
    const log = "12:00 ERROR export failed\n12:01 INFO retried";
    expect(await readChatFile(await sent("app.log", log), roots)).toMatchObject({
      text: log,
      lines: 2,
    });
    expect(await readChatFile(await sent("notes.txt", ACCENTED), roots)).toMatchObject({
      text: ACCENTED,
    });
  });

  it("reads a file of exactly the limit, and refuses one a byte over it, naming the file and the sizes", async () => {
    const at = await sent("at.log", "a".repeat(MAX_CHAT_FILE_BYTES));
    expect((await readChatFile(at, roots)).bytes).toBe(MAX_CHAT_FILE_BYTES);
    const over = await sent("big.log", "a".repeat(MAX_CHAT_FILE_BYTES + 1));
    await expect(readChatFile(over, roots)).rejects.toThrow(
      `The file big.log was not read: it is ${String(MAX_CHAT_FILE_BYTES + 1)} bytes, over the limit of ${String(MAX_CHAT_FILE_BYTES)} bytes. Tell the person which file and why, and do not describe what it holds.`,
    );
  });

  it("takes its limit from the caller", async () => {
    const path = await sent("small.txt", "hello");
    await expect(readChatFile(path, roots, 4)).rejects.toThrow(/over the limit of 4 bytes/);
    expect((await readChatFile(path, roots, 5)).text).toBe("hello");
  });

  it("refuses a file that is not UTF-8 text or holds binary data, and gives none of its bytes", async () => {
    const png = await sent(
      "shot.png",
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    const refused = readChatFile(png, roots);
    await expect(refused).rejects.toThrow(
      /^The file shot\.png was not read: it is not UTF-8 text, so it is not a text file that can be read\. .*do not describe what it holds\.$/,
    );
    const latin1 = await sent("old.csv", Buffer.from("caf\xe9\n", "latin1"));
    await expect(readChatFile(latin1, roots)).rejects.toThrow(
      /old\.csv was not read: it is not UTF-8/,
    );
    const nul = await sent("dump.bin", Buffer.from("abc\0def"));
    await expect(readChatFile(nul, roots)).rejects.toThrow(
      /dump\.bin was not read: it holds binary data/,
    );
  });

  it("refuses a PDF or PostScript file even when all its bytes are ASCII", async () => {
    const pdf =
      "%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n";
    await expect(readChatFile(await sent("report.pdf", pdf), roots)).rejects.toThrow(
      "The file report.pdf was not read: it is a PDF file, not a text file. Tell the person which file and why, and do not describe what it holds.",
    );
    // The bytes decide, so a renamed PDF is refused too.
    await expect(readChatFile(await sent("report.txt", pdf), roots)).rejects.toThrow(
      /report\.txt was not read: it is a PDF file/,
    );
    await expect(
      readChatFile(await sent("page.ps", "%!PS-Adobe-3.0\nshowpage\n"), roots),
    ).rejects.toThrow(/page\.ps was not read: it is a PostScript file, not a text file/);
  });

  it("says an empty file is empty", async () => {
    expect(await readChatFile(await sent("empty.txt", ""), roots)).toEqual({
      file: "empty.txt",
      bytes: 0,
      lines: 0,
      text: "",
      note: "The file is empty.",
    });
  });

  it("drops a byte order mark", async () => {
    const path = await sent("bom.csv", Buffer.from(`${BOM}a,b\n`, "utf8"));
    expect((await readChatFile(path, roots)).text).toBe("a,b\n");
  });

  it("reads nothing outside the chat cache, through a link, or from a URL", async () => {
    const outside = join(dir, "secret.txt");
    await writeFile(outside, "secret");
    await expect(readChatFile(outside, roots)).rejects.toThrow(
      "The file secret.txt was not read: it is not in the chat attachment cache, so it cannot be read.",
    );
    const link = join(documents, "link.txt");
    await symlink(outside, link);
    await expect(readChatFile(link, roots)).rejects.toThrow(
      /link\.txt was not read: it is a symbolic link/,
    );
    await expect(readChatFile("https://example.com/a.txt", roots)).rejects.toThrow(/is a URL/);
    await expect(readChatFile(join(documents, "gone.txt"), roots)).rejects.toThrow(
      /gone\.txt was not read: it does not exist/,
    );
  });
});
