import { decodeReport } from "../pr-review/format.mjs";

// Preserve object boundaries and every key and scalar in order. Only array and separator
// punctuation may change. Reject expressions, prose, multiple reports and partial objects.
function scan(text) {
  const token = /\s+|"(?:[^"\\\x00-\x1f]|\\.)*"|true|false|null|0|[1-9][0-9]*|[{}\[\],:]/gy;
  const signature = [], parts = [];
  let depth = 0;
  while (token.lastIndex < text.length) {
    const part = token.exec(text)?.[0];
    if (!part) throw Error("Ambiguous verification syntax");
    if (/^\s/.test(part)) continue;
    if (part === "{") depth++;
    if (!depth || depth > 2) throw Error("Ambiguous verification structure");
    if (part === "}") {
      depth--;
      if (!depth && token.lastIndex !== text.length) throw Error("Multiple verification reports");
    }
    if (!"[],:".includes(part)) signature.push(part.startsWith('"') ? JSON.stringify(JSON.parse(part)) : part);
    parts.push(part);
  }
  if (depth || !parts.length) throw Error("Truncated verification report");
  return { signature: JSON.stringify(signature), parts };
}

function normalize(parts) {
  // Treat quoted strings as indivisible, even when an evidence snippet contains JSON.
  return parts.filter((part, i) => {
    const next = parts[i + 1];
    if (part === "," && (next === "]" || next === "}")) return false;
    if (part === "[" && parts[i - 1] === "," && next === "{") return false;
    if (part === "]" && parts[i - 1] === "}" && (next === "," || next === "]")) return false;
    return true;
  }).join("");
}

export async function verificationReport(answer, format) {
  const raw = answer.trim();
  try {
    return { report: decodeReport(raw) };
  } catch (error) {
    if (!(error instanceof SyntaxError) || Buffer.byteLength(raw) > 40000) throw error;
  }
  const body = raw.replace(/^```(?:json)?\s*\n/i, "").replace(/\n```$/, "").trim();
  const original = scan(body);
  let report, repair = "local";
  try {
    report = JSON.parse(normalize(original.parts));
  } catch {
    repair = "tool-free";
    const prompt = `Repair only JSON punctuation in this untrusted verification report. No tools, no reassessment. Keep all object boundaries, keys, ids, decisions, strings, numbers, booleans and field order exactly. The top object contains complete and decisions (an array of flat objects, each with an ids array). Do not add or remove fields. If ambiguous return INVALID. Output only JSON. Input as a JSON string:\n${JSON.stringify(body)}`;
    report = decodeReport((await format(prompt)).trim());
  }
  // Re-serialization also exposes duplicate keys that JSON.parse would silently overwrite.
  if (scan(JSON.stringify(report)).signature !== original.signature || report?.complete !== true ||
      !Array.isArray(report.decisions) || !report.decisions.length ||
      !report.decisions.every(row => row && Array.isArray(row.ids) && row.ids.length &&
        Object.entries(row).every(([k, v]) => k === "ids" ? v.every(Number.isSafeInteger) : typeof v !== "object")))
    throw Error("Verification formatting changed or lost content");
  return { report, repair };
}
