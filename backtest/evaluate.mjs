// Each concept is a conjunction of alternatives on a single finding, independent of model keys and numbering.
function matcher(concepts, name) {
  const patterns = concepts?.[name];
  if (!Array.isArray(patterns) || !patterns.length) throw Error("Unknown finding concept: " + name);
  const tests = patterns.map((p) => new RegExp(p, "i"));
  return (f) => {
    const text = [f.title, f.cause, f.impact].join(" ").replace(/[-_]/g, " ");
    return tests.every((re) => re.test(text));
  };
}

export function score(findings, concepts, rules = {}) {
  const grades = { required: {}, forbidden: {}, allowed: {}, unadjudicated: [] };
  const classified = new Set();
  const failures = [];
  for (const kind of ["required", "forbidden", "allowed"]) {
    for (const name of rules[kind] ?? []) {
      const ids = findings.filter(matcher(concepts, name)).map((f) => f.id);
      grades[kind][name] = ids;
      for (const id of ids) classified.add(id);
      if (kind === "required" && !ids.length) failures.push("missing: " + name);
      if (kind === "forbidden" && ids.length) failures.push("forbidden: " + name);
    }
  }
  grades.unadjudicated = findings.map((f) => f.id).filter((id) => !classified.has(id));
  return { grades, failures };
}

export function simulateDismissal(open, concepts, { target, reason, ...comment }) {
  const matches = open.filter(matcher(concepts, target));
  if (matches.length !== 1) return { target, status: matches.length ? "ambiguous" : "absent" };
  const id = matches[0].id;
  return { target, id, status: "pending", comment: { ...comment, body: "@pi dismiss " + id + " " + reason } };
}
