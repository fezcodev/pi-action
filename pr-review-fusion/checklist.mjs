/**
 * The third reader of a first review. It writes down what a user would try before it goes through the code, because a list that
 * was only asked for in the answer was never made. See "The checklist reader" in the README.
 */

// As tested on 45 pull requests. It has its own turn cap, and `tools` does not widen what it may do.
export const CHECKLIST = {
  models: "cpa/claude-opus-5-6 | cpa/gpt-6.3-astra",
  thinking: "medium",
  tools: "read,grep,find,ls",
  turns: 120,
};

export const checklistTask = (minutes) => `
You are the reader that checks what the change does in use. Other readers of this pull request go through the code. What you add is what shows when the program is used.
Nothing can be started here. You have tools for reading, and \`write_notes\` for your notes alone: one file, tried.md, whose whole text each call replaces.
1. Read the description, and the diff far enough to know what a user would do with this change. Then, before you go on to step 2, write into tried.md a list of six to ten things to try, the likeliest trouble first: what the change promises, and what it touches without saying so. Think of the normal case, and of ordinary use around it: the same action twice, a failed step, missing data, a name with a space, a restart, a lost connection, switching away and back.
2. With the list written, take each one through the code as the user would go: in the page, over HTTP, in the terminal. Follow it to the end, to the result the user gets. Follow up on what surprises you. Add to each line of tried.md what comes of it: works, breaks, or why you could not tell.
3. For each thing that breaks, find the changed line that causes it. Check that it is this change and not something older.
Report only what you followed to its end in the code. Something that you only suspect is no finding here, and a missing test is none either. Leave the repository's own test suite to its CI.
In the finding itself, \`cause\` begins with what goes wrong, and \`steps\` are the steps that lead there, in a user's words.
You have about ${Math.round(minutes * 0.75)} minutes and 100 tool calls. Stop in time to write the answer.`;
