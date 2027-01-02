/**
 * A pi extension with one tool, for a reader that otherwise only reads: it replaces the text of one file. The runner sets the path
 * (`--notes`), and the model can neither choose nor see it. Nothing runs or reads the file afterwards.
 */

import { constants, writeFileSync } from "node:fs";

export const NOTES_TOOL = "write_notes";
export const MAX_NOTES_BYTES = 20_000;

export default function (pi) {
  const file = process.env.PI_REVIEW_NOTES_FILE;
  if (!file) throw Error("PI_REVIEW_NOTES_FILE is not set");
  pi.registerTool({
    name: NOTES_TOOL,
    label: "Write notes",
    description: `Write your notes file, tried.md. The text replaces everything in it, at most ${MAX_NOTES_BYTES} bytes. No other file can be written.`,
    promptSnippet: "Replace the text of your notes file, tried.md",
    parameters: {
      type: "object",
      properties: { text: { type: "string", description: "The whole new text of tried.md" } },
      required: ["text"],
      additionalProperties: false,
    },
    executionMode: "sequential",
    async execute(_id, { text }) {
      const bytes = Buffer.byteLength(text);
      if (bytes > MAX_NOTES_BYTES) throw Error(`The notes have ${bytes} bytes, at most ${MAX_NOTES_BYTES} are allowed. Nothing was written.`);
      const { O_WRONLY, O_CREAT, O_TRUNC, O_NOFOLLOW } = constants;
      writeFileSync(file, text, { mode: 0o600, flag: O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW });
      return { content: [{ type: "text", text: `tried.md now holds these ${bytes} bytes.` }], details: undefined };
    },
  });
}
