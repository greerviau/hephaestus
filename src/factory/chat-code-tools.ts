import { z } from "zod";
import type { ProjectCode } from "./project-code.js";
import { tool } from "./tool.js";

const ROLES = ["communicator", "lead", "improver", "screener", "surveyor"] as const;

const repo = z.string().describe("owner/repo of a factory project");

const ONLY_READS =
  "It reads only, and cannot change a repo or run its code. When it gives an error, say what it says and do not guess what the code holds.";

/** The code reader, which is undefined when Hephaestus has no GitHub reader. */
function reader(code: ProjectCode | undefined): ProjectCode {
  if (code === undefined) throw new Error("Project code is not available.");
  return code;
}

/** The read-only tools for a factory project's code. Their logic is in {@link ProjectCode}. */
export const CODE_TOOLS = [
  tool({
    name: "list_project_files",
    description: `Read-only list of one directory of a factory project's code on its default branch: each entry's path, its type (file or dir), and a file's size in bytes. ${ONLY_READS}`,
    shape: {
      repo,
      path: z
        .string()
        .optional()
        .describe("a directory in the repo, such as src/factory; leave it out for the root"),
    },
    roles: ROLES,
    readOnly: true,
    run: ({ repo, path }, { projectCode }) => reader(projectCode).list(repo, path),
  }),
  tool({
    name: "read_project_file",
    description: `Read-only text of one file of a factory project's code on its default branch. A long file is cut: the text ends with a note, and next_start_line, with next_start_column when a line is longer than one read, is where to read on. ${ONLY_READS}`,
    shape: {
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
    roles: ROLES,
    readOnly: true,
    run: ({ repo, path, start_line, start_column }, { projectCode }) =>
      reader(projectCode).read(repo, path, start_line, start_column),
  }),
  tool({
    name: "search_project_code",
    description: `Read-only search of a factory project's code on its default branch for a term, giving the paths of matching files and their matching lines; read a file for its context. ${ONLY_READS}`,
    shape: {
      repo,
      query: z.string().min(1).describe("a term to find in the code, such as a function's name"),
    },
    roles: ROLES,
    readOnly: true,
    run: ({ repo, query }, { projectCode }) => reader(projectCode).search(repo, query),
  }),
];
