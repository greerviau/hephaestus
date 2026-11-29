import { factoryProject, reason } from "./project-context.js";

/**
 * Read-only access to a factory project's code for the chat agent: list a directory, read a file,
 * and search the code, all on GitHub's default branch. The source can only read, so nothing here
 * can change a repo or run its code.
 */
export interface CodeEntry {
  path: string;
  type: "file" | "dir" | "symlink" | "submodule";
  size: number;
}

/** What sits at a path: a directory's entries, a file's bytes, or a link the tools do not follow. */
export type CodeContents =
  | { type: "dir"; entries: CodeEntry[] }
  | { type: "file"; data: Buffer }
  | { type: "symlink" | "submodule" };

export interface CodeMatch {
  path: string;
  /** Snippets of the file around the match, as the code search gives them. */
  fragments: string[];
}

export interface ProjectCodeSource {
  /** What is at a path on the default branch, "" for the root, or undefined when nothing is. */
  contents(repo: string, path: string): Promise<CodeContents | undefined>;
  /** Files on the default branch whose code matches the term. */
  searchCode(repo: string, query: string): Promise<CodeMatch[]>;
}

/** The most text one read gives; a longer file is read on from the line the notice names. */
export const MAX_FILE_CHARS = 24_000;
/** The largest file a read fetches. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** The most lines one search match gives. */
const MAX_MATCH_LINES = 10;
/** A NUL in a file's first bytes marks it as binary, as git decides. */
const BINARY_SNIFF_BYTES = 8000;

export interface ProjectDirectory {
  repo: string;
  path: string;
  entries: { path: string; type: CodeEntry["type"]; size?: number }[];
}

export interface ProjectFile {
  repo: string;
  path: string;
  start_line: number;
  end_line: number;
  total_lines: number;
  text: string;
  truncated: boolean;
  /** The start_line that reads on from where this text was cut. */
  next_start_line?: number;
  /** With next_start_line, the start_column that reads on inside a line longer than a read gives. */
  next_start_column?: number;
}

export interface ProjectSearch {
  repo: string;
  query: string;
  matches: { path: string; lines: string[] }[];
  note?: string;
}

/** A repo-relative path, or an error for one that could name anything outside the repo. */
function cleanPath(path: string): string {
  const trimmed = path.trim().replace(/^\/+|\/+$/g, "");
  if (trimmed === "") return "";
  // A dot segment would let GitHub's URL resolve to another repo's endpoint.
  if (trimmed.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`${path} is not a path in the repo. Pass one such as src/index.ts.`);
  }
  return trimmed;
}

export class ProjectCode {
  constructor(
    private readonly source: ProjectCodeSource,
    /** The deployed config's project repos. */
    private readonly projects: () => string[],
  ) {}

  private async contents(repo: string, path: string): Promise<CodeContents> {
    let found: CodeContents | undefined;
    try {
      found = await this.source.contents(repo, path);
    } catch (error) {
      throw new Error(`Could not read ${repo} from GitHub: ${reason(error)}`, { cause: error });
    }
    if (found === undefined) {
      throw new Error(
        path === ""
          ? `${repo} has no files on its default branch.`
          : `${path} does not exist on ${repo}'s default branch.`,
      );
    }
    return found;
  }

  /** The entries of one directory on the default branch; the root when path is left out. */
  async list(repo: string, path = ""): Promise<ProjectDirectory> {
    const name = factoryProject(this.projects(), repo);
    const clean = cleanPath(path);
    const found = await this.contents(name, clean);
    if (found.type === "file") {
      throw new Error(`${clean} is a file; read it with read_project_file.`);
    }
    if (found.type !== "dir") {
      throw new Error(`${clean} is a ${found.type}, which cannot be listed.`);
    }
    return {
      repo: name,
      path: clean,
      entries: found.entries.map((entry) =>
        entry.type === "file"
          ? { path: entry.path, type: entry.type, size: entry.size }
          : { path: entry.path, type: entry.type },
      ),
    };
  }

  /** One file's text on the default branch, from start_line and start_column, cut to fit with a note on where to read on. */
  async read(repo: string, path: string, startLine = 1, startColumn = 1): Promise<ProjectFile> {
    const name = factoryProject(this.projects(), repo);
    const clean = cleanPath(path);
    if (clean === "") throw new Error("Pass a file's path.");
    const found = await this.contents(name, clean);
    if (found.type === "dir") {
      throw new Error(`${clean} is a directory; list it with list_project_files.`);
    }
    if (found.type !== "file") {
      throw new Error(`${clean} is a ${found.type}, which cannot be read.`);
    }
    if (found.data.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
      throw new Error(
        `${clean} is a binary file of ${String(found.data.length)} bytes and cannot be shown as text.`,
      );
    }
    const lines = found.data.toString("utf8").match(/[^\n]*\n|[^\n]+$/g) ?? [];
    const total = lines.length;
    const base = { repo: name, path: clean, start_line: startLine, total_lines: total };
    if (total === 0 && startLine === 1) {
      return { ...base, end_line: 0, text: "", truncated: false };
    }
    if (startLine < 1 || startLine > total) {
      throw new Error(
        `${clean} has ${String(total)} lines; pass a start_line from 1 to ${String(total)}.`,
      );
    }
    const line = lines[startLine - 1] ?? "";
    if (startColumn < 1 || startColumn > line.length) {
      throw new Error(
        `Line ${String(startLine)} of ${clean} has ${String(line.length)} characters; pass a start_column from 1 to ${String(line.length)}.`,
      );
    }
    const first = line.slice(startColumn - 1);
    if (first.length > MAX_FILE_CHARS) {
      // A line longer than the limit, such as minified code, is read on in the same line.
      const column = startColumn + MAX_FILE_CHARS;
      return {
        ...base,
        end_line: startLine,
        text: `${first.slice(0, MAX_FILE_CHARS)}\n[cut: line ${String(startLine)} is longer than ${String(MAX_FILE_CHARS)} characters; read on with start_line ${String(startLine)} and start_column ${String(column)}]`,
        truncated: true,
        next_start_line: startLine,
        next_start_column: column,
      };
    }
    let end = startLine;
    let size = first.length;
    while (end < total && size + (lines[end]?.length ?? 0) <= MAX_FILE_CHARS) {
      size += lines[end]?.length ?? 0;
      end++;
    }
    const shown = first + lines.slice(startLine, end).join("");
    if (end === total) return { ...base, end_line: end, text: shown, truncated: false };
    return {
      ...base,
      end_line: end,
      text: `${shown}\n[cut: lines ${String(startLine)}-${String(end)} of ${String(total)} shown; read on with start_line ${String(end + 1)}]`,
      truncated: true,
      next_start_line: end + 1,
    };
  }

  /** Files on the default branch whose code matches the term, each with its matching lines. */
  async search(repo: string, query: string): Promise<ProjectSearch> {
    const name = factoryProject(this.projects(), repo);
    const term = query.trim();
    if (term === "") throw new Error("Pass a term to search for.");
    let found: CodeMatch[];
    try {
      found = await this.source.searchCode(name, term);
    } catch (error) {
      throw new Error(`Could not search ${name} on GitHub: ${reason(error)}`, { cause: error });
    }
    const words = term.toLowerCase().split(/\s+/);
    const matches = found.map((match) => {
      const lines = [
        ...new Set(
          match.fragments
            .flatMap((fragment) => fragment.split("\n"))
            .map((line) => line.trim())
            .filter((line) => line !== ""),
        ),
      ];
      const hits = lines.filter((line) => words.some((word) => line.toLowerCase().includes(word)));
      return {
        path: match.path,
        lines: (hits.length > 0 ? hits : lines).slice(0, MAX_MATCH_LINES),
      };
    });
    if (matches.length > 0) return { repo: name, query: term, matches };
    return {
      repo: name,
      query: term,
      matches,
      note: `No code on ${name}'s default branch matches "${term}". The search covers files under 384 KB on the default branch; try another term, or list and read files.`,
    };
  }
}
