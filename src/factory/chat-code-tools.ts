import { z } from "zod";
import type { ProjectCode } from "./project-code.js";

/** The read-only tools for a factory project's code. Their logic is in {@link ProjectCode}. */
export const CODE_TOOLS = [
  "list_project_files",
  "read_project_file",
  "search_project_code",
] as const;

export type CodeTool = (typeof CODE_TOOLS)[number];

const repo = z.string().describe("owner/repo of a factory project");

export const CODE_SHAPES = {
  list_project_files: {
    repo,
    path: z
      .string()
      .optional()
      .describe("a directory in the repo, such as src/factory; leave it out for the root"),
  },
  read_project_file: {
    repo,
    path: z.string().min(1).describe("a file in the repo, such as src/factory/pipeline.ts"),
    start_line: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe("the line to start from, such as the next_start_line a cut read gave; default 1"),
    start_column: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        "the character in start_line to start from, such as the next_start_column a cut read gave; default 1",
      ),
  },
  search_project_code: {
    repo,
    query: z.string().min(1).describe("a term to find in the code, such as a function's name"),
  },
} satisfies Record<CodeTool, z.ZodRawShape>;

export type CodeRegister = <T extends CodeTool>(
  tool: T,
  description: string,
  run: (args: z.infer<z.ZodObject<(typeof CODE_SHAPES)[T]>>) => unknown,
) => void;

const ONLY_READS =
  "It reads only, and cannot change a repo or run its code. When it gives an error, say what it says and do not guess what the code holds.";

/** Registers the code tools; `code` is undefined when Hephaestus has no GitHub reader. */
export function registerCodeTools(register: CodeRegister, code: ProjectCode | undefined): void {
  const reader = (): ProjectCode => {
    if (code === undefined) throw new Error("Project code is not available.");
    return code;
  };
  register(
    "list_project_files",
    `Read-only list of one directory of a factory project's code on its default branch: each entry's path, its type (file or dir), and a file's size in bytes. ${ONLY_READS}`,
    ({ repo, path }) => reader().list(repo, path),
  );
  register(
    "read_project_file",
    `Read-only text of one file of a factory project's code on its default branch. A long file is cut: the text ends with a note, and next_start_line, with next_start_column when a line is longer than one read, is where to read on. ${ONLY_READS}`,
    ({ repo, path, start_line, start_column }) =>
      reader().read(repo, path, start_line, start_column),
  );
  register(
    "search_project_code",
    `Read-only search of a factory project's code on its default branch for a term, giving the paths of matching files and their matching lines; read a file for its context. ${ONLY_READS}`,
    ({ repo, query }) => reader().search(repo, query),
  );
}
