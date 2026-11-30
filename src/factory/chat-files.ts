import { basename } from "node:path";
import { cacheFolders, CacheFileError, readCachedFile } from "./attachments.js";

/** The largest file, in bytes, whose text the chat agent may read; a larger one gets a notice instead. */
export const MAX_CHAT_FILE_BYTES = 100 * 1024;

/** The text of a file a person sent in the chat. */
export interface ChatFile {
  file: string;
  bytes: number;
  lines: number;
  text: string;
  note?: string;
}

/** A sent file whose text cannot be given; the message names the file and the reason. */
export class ChatFileError extends Error {}

/** Document formats that can be all ASCII but are not text a person reads, by how their bytes start. */
const DOCUMENT_SIGNATURES: readonly (readonly [string, string])[] = [
  ["%PDF-", "PDF"],
  ["%!PS", "PostScript"],
];

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

/**
 * Reads the text of a file a person sent in the chat, from the role's Hermes
 * media caches only, with the same checks as an attachment. Only UTF-8 text
 * is given, such as a text, CSV, or log file; a file with other bytes, a PDF
 * or PostScript file, or one over `limit` bytes, is refused with a notice
 * that names it and says why.
 */
export async function readChatFile(
  file: string,
  roots: readonly string[],
  limit = MAX_CHAT_FILE_BYTES,
): Promise<ChatFile> {
  const name = basename(file);
  const refuse = (why: string): ChatFileError =>
    new ChatFileError(
      `The file ${name} was not read: it ${why}. Tell the person which file and why, and do not describe what it holds.`,
    );
  let data: Buffer;
  try {
    data = await readCachedFile(file, await cacheFolders(roots), limit, "read");
  } catch (error) {
    if (error instanceof CacheFileError) throw refuse(error.reason);
    throw error;
  }
  let text: string;
  try {
    text = UTF8.decode(data);
  } catch {
    throw refuse("is not UTF-8 text, so it is not a text file that can be read");
  }
  const format = DOCUMENT_SIGNATURES.find(([start]) => text.startsWith(start))?.[1];
  if (format !== undefined) throw refuse(`is a ${format} file, not a text file`);
  // UTF-8 allows a NUL byte, but no text file holds one.
  if (text.includes("\0")) throw refuse("holds binary data, so it is not a text file");
  if (text === "") {
    return { file: name, bytes: data.length, lines: 0, text, note: "The file is empty." };
  }
  const lines = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  return { file: name, bytes: data.length, lines, text };
}
