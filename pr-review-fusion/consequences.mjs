import { decodeReport } from "../pr-review/format.mjs";

const checks = ["introduced", "reachable", "demonstrable", "actionable"];
const policy = {
  "data-loss": "block",
  "wrong-operation": "block",
  "silent-failure": "block",
  "workflow-failure": "block",
  degradation: "advisory",
  "recovery-guidance": "advisory",
  cosmetic: "discard",
  none: "discard",
};

export function classify(answer, consequences = false) {
  let data;
  try {
    data = decodeReport(answer.trim());
  } catch {
    throw Error("Invalid verification JSON");
  }
  if (!checks.every((k) => typeof data?.[k] === "boolean")) throw Error("Missing verification check");
  // Private audit evidence may exceed the concise prompt target; never truncate the rationale.
  if (typeof data.evidence !== "string" || data.evidence.trim().length < 16 || data.evidence.length > 4096 ||
      /[\r\n\0]|<!--/.test(data.evidence)) throw Error("Invalid verification evidence");
  const { introduced, reachable, demonstrable, actionable, material, consequence, evidence } = data;
  const facts = { introduced, reachable, demonstrable, actionable, evidence };
  const eligible = checks.every((k) => data[k]);
  if (consequences) {
    if (typeof consequence !== "string" || !Object.hasOwn(policy, consequence)) throw Error("Invalid consequence");
    if (demonstrable && consequence === "none") throw Error("Demonstrated failure needs a consequence");
    return { ...facts, consequence, disposition: eligible ? policy[consequence] : "discard" };
  }
  if (typeof material !== "boolean") throw Error("Missing materiality check");
  return { ...facts, material, disposition: !eligible ? "discard" : material ? "block" : "advisory" };
}

export const consequenceCategories = `- consequence: choose one exact string below for the direct observed result, not hypothetical downstream harm. If several apply, prefer the first matching definition.
  none: no incorrect behavior established on this head, including an already fixed claim.
  recovery-guidance: the defect is confined to explanatory help or suggested repair steps, not execution of the original operation.
  cosmetic: presentation or wording only, no change to meaning or ability to complete the task.
  data-loss: user work or persisted state is actually destroyed or corrupted, not merely obscured, stale or temporarily unavailable.
  wrong-operation: the program executes a different operation or acts on a different target from the one requested; not just an incorrect status or message.
  silent-failure: the requested operation fails without a failure signal or reports success when it did not complete. A documented skip, explicit error or missing optional detail alone does not qualify.
  workflow-failure: a supported primary task cannot complete, including an indefinite hang, with no ordinary retry or supported alternative that achieves the same result.
  degradation: a demonstrated functional loss short of the above, such as extra latency, wasted resources, reduced visibility or a recoverable interruption.`;

export const consequenceRubric = `${consequenceCategories}
- evidence: one line (16–800 characters) citing path:line, trigger, expected vs actual result or decisive rebuttal. State what the user observes, including any error signal, recovery or workaround. Do not recommend a merge decision.
Required keys: introduced, reachable, demonstrable, actionable (booleans), consequence (string), evidence (string).`;
