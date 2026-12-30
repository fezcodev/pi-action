import { codeAt } from "./declines.mjs";
import { decodeReport } from "./format.mjs";
import { footer } from "../lib/common.mjs";
import { REVIEW_MARKER, addedLines, parseResult, planReview, productLines } from "./review.mjs";

// Keep the checkpoint on the review itself. Standard base64 cannot close an HTML comment.
const marker = /<!-- pi-review-v1:([A-Za-z0-9+/=]+) -->\s*$/;
export const partialMarker = "<!-- pi-review-partial -->";

export function checkpoint(reviews, bot) {
  const ours = reviews.filter((r) => bot && r.author === bot && r.body?.includes(REVIEW_MARKER));
  const latest = ours.findLast((r) => !r.body.includes(partialMarker));
  const match = latest?.body.match(marker);
  if (!match) return null;
  const state = JSON.parse(Buffer.from(match[1], "base64").toString());
  if (
    !Array.isArray(state.open) ||
    !Array.isArray(state.dismissed) ||
    !Number.isSafeInteger(state.next) ||
    !/^[a-f0-9]{40}$/.test(state.head)
  )
    throw Error("Invalid Pi review checkpoint");
  return {
    ...state,
    afterPartial: latest !== ours.at(-1),
    review: latest.id,
    event: latest.state,
    submitted: latest.submitted_at,
  };
}

export function parseCommand(body) {
  const match = /^@pi[ \t]+dismiss[ \t]+(all|[1-9]\d*(?:[ \t]*,[ \t]*[1-9]\d*)*)[ \t]+(.+)$/i.exec(body?.trim());
  if (!match) return null;
  const reason = match[2].replace(/^[-—: ]+/, "").trim();
  if (!reason || /^[,\d\s]+$/.test(reason)) return null;
  return { ids: match[1].toLowerCase() === "all" ? "all" : match[1].split(",").map(Number), reason };
}

export function priorFindings(previous, comments, canDismiss, onIgnored = () => {}) {
  let open = previous?.open ?? [];
  const dismissed = [...(previous?.dismissed ?? [])];
  const accepted = [];
  if (previous?.event === "DISMISSED") {
    dismissed.push(...open.map((f) => ({ ...f, by: "GitHub review dismissal" })));
    open = [];
  }
  for (const comment of comments) {
    if (comment.author_type !== "User" || !/^\s*@pi[ \t]+dismiss\b/i.test(comment.body)) continue;
    // Written while the last run was at work, which posted its review after it and did not see it.
    const missed = comment.id > previous?.seen;
    if (previous && !missed && Date.parse(comment.created_at) < Date.parse(previous.submitted)) continue;
    const command = parseCommand(comment.body);
    let reason;
    if (!comment.id || comment.updated_at !== comment.created_at)
      reason = "Edited or unidentified comment. Post a new command.";
    else if (!command) reason = "Expected @pi dismiss followed by finding numbers or all, then a reason on the same line.";
    else if (previous?.afterPartial) reason = "The last review was incomplete. Wait for a complete review.";
    else if (!open.length) reason = "No open findings from a complete review.";
    else if (!(missed && command.ids !== "all") && !(Date.parse(comment.created_at) > Date.parse(previous.submitted))) reason = "Comment must follow the review.";
    else if (command.ids !== "all" && !command.ids.every((id) => open.some((f) => f.id === id)))
      reason = "One or more finding numbers are not open. Use the current review's numbers.";
    else if (!canDismiss(comment.author)) reason = "Could not verify repository write permission.";
    if (reason) {
      onIgnored(reason);
      continue;
    }
    const ids = command.ids === "all" ? open.map((f) => f.id) : command.ids;
    dismissed.push(
      ...open.filter((f) => ids.includes(f.id)).map((f) => ({ ...f, by: comment.author, comment: comment.id }))
    );
    open = open.filter((f) => !ids.includes(f.id));
    accepted.push(comment.id);
  }
  return { open, dismissed, accepted };
}

export function prepareHistory(history, pr, previous, findings, bot) {
  const { head_sha: headSha } = pr;
  const roundCap = history.round_cap;
  Object.assign(history, findings, { previous, next: previous?.next ?? 1, bot });
  if (previous) {
    history.round = previous.round + Number(previous.head !== headSha);
    history.earlier_rounds = history.round - 1;
    history.past_cap = history.round > roundCap;
    history.last_reviewed_sha =
      previous.base === pr.base && previous.baseSha === pr.base_sha && previous.head !== headSha ? previous.head : null;
  } else if (bot) {
    // An older action's review has no coverage or target information.
    history.last_reviewed_sha = null;
  }
  return history;
}

export function scope(history) {
  if (!history.since_last_review) return "full";
  return history.past_cap ? "verification" : "incremental";
}

const REMOVE_FIRST =
  "**Before you repair this, ask whether the code is needed:** its file already drew a blocker, or it was added after one. If it is there only because of a review, remove or simplify it. Otherwise: ";

function line(value, max = 600) {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\r\n\x00]|<!--/.test(value)) {
    throw Error("Expected a concise, nonempty single-line finding field");
  }
  return value.trim();
}

const SERIOUS = ["data-loss", "security", "wrong-action"];
const KINDS = ["rare-input", "rare-setup", "timing", "failure", "old-state", "attacker"];

function facts({ steps, conditions, consequence }) {
  if (!Array.isArray(conditions) || !conditions.every((c) => KINDS.includes(c?.kind)))
    throw Error("List the conditions of each finding by kind, or []");
  if (![...SERIOUS, "other"].includes(consequence)) throw Error("Invalid consequence");
  return {
    steps: line(steps, 300),
    conditions: conditions.map(({ kind, what }) => ({ kind, what: line(what, 200) })),
    consequence,
  };
}

// Code decides from stated facts. Ordinary use always blocks, two kinds of bad luck at once never do. One kind
// blocks in the first round, later only when the loss is serious. Repeating a kind changes nothing.
function blocks({ conditions, consequence }, round) {
  const kinds = new Set(conditions.map((c) => c.kind)).size;
  return !kinds || (kinds === 1 && (!(round > 1) || SERIOUS.includes(consequence)));
}

// Reviewer, synthesizer, apply and offline replay all use this contract. `verdict` is the model's;
// what blocks is `open`. `deferred` is true but not work for this PR.
export function assess(result, history, files) {
  const parsed = parseResult(result);
  const { verdict } = parsed;
  if (verdict !== "approve" && verdict !== "request-changes") throw Error("Invalid review verdict");
  let data;
  try {
    data = parsed.report ? decodeReport(parsed.report) : { findings: [], fixed: [] };
  } catch {
    throw Error("Expected JSON after VERDICT");
  }
  if (!Array.isArray(data?.findings) || !Array.isArray(data.fixed) || data.findings.length > 20)
    throw Error("Invalid findings or fixed list");
  const pending = new Set(history.open.map((f) => f.id));
  const account = (id) => {
    if (!pending.delete(id)) throw Error("Unknown or repeated prior finding number");
  };
  const fixed = data.fixed.map((item) => {
    const { id, path, line: number } = item ?? {};
    account(id);
    const original = history.open.find((f) => f.id === id);
    if (
      (path !== original.path && !files.some((file) => file.filename === path)) ||
      !Number.isSafeInteger(number) ||
      number < 1
    )
      throw Error("Resolution requires a location in the original or changed files");
    const evidence = line(item.evidence);
    if (evidence.length < 16 || evidence === original.fix)
      throw Error("Explain why the original failure no longer occurs");
    return { id, path, line: number, evidence };
  });
  let next = history.next;
  const keys = new Set(history.dismissed.map((f) => f.key));
  const known = new Set(history.previous?.deferred?.map((f) => f.key));
  const deferred = [];
  const open = data.findings
    .map((item) => {
      const prior = history.open.find((f) => f.id === item.id);
      if (item.id != null) account(item.id);
      const key = line(item.key, 100);
      if (prior && prior.key !== key) throw Error("A retained number must keep its original finding key");
      if (!/^[a-z0-9-]+$/.test(key) || keys.has(key)) throw Error("Invalid, duplicate or dismissed finding key");
      if (!prior && history.open.some((f) => f.key === key)) throw Error("Use the existing finding number");
      keys.add(key);
      const path = line(item.path, 500);
      if (!files.some((f) => f.filename === path) || !Number.isSafeInteger(item.line) || item.line < 1)
        throw Error("Cite a changed file and positive line");
      const change = prior && item.change ? line(item.change, 300) : "";
      // A dismissal of the old failure must not cover a materially different trigger.
      const retain = prior && (!change || change === prior.change);
      const finding = {
        ...(change ? { change } : {}),
        ...(retain && prior.again ? { again: true } : {}),
        key,
        path,
        line: item.line,
        title: line(item.title, 140),
        impact: line(item.impact),
        cause: line(item.cause),
        fix: line(item.fix),
        // The first record stands, so an unchanged finding cannot drift across the bar.
        ...facts(retain && prior.conditions ? prior : item),
      };
      if (known.has(key) || !blocks(finding, history.round)) {
        deferred.push(retain ? { id: prior.id, ...finding } : finding);
        return null;
      }
      return { id: retain ? prior.id : next++, ...finding };
    })
    .filter(Boolean)
    .sort((a, b) => a.id - b.id);
  if (pending.size) throw Error("Each prior blocker must be retained or explicitly fixed");
  if ((verdict === "approve") !== !data.findings.length) throw Error("Verdict conflicts with findings");
  const recurring = open.length && open.every((f) => history.open.some((old) => old.id === f.id));
  const step = history.past_cap && recurring && data.step ? line(data.step, 400) : "";
  return { open, deferred, next, verdict, step, fixed };
}

export function publication({
  history,
  pr,
  files,
  result,
  mode,
  partial,
  repo,
  model,
  delta = "",
  textOf = () => "",
  server = "https://github.com",
}) {
  if (history.settled) {
    // Nothing was reviewed: the last review stands, without what was settled since.
    pr = { ...pr, base_sha: history.previous.baseSha };
    partial = false;
  }
  const assessed = history.settled
    ? { open: history.open, next: history.next, verdict: history.open.length ? "request-changes" : "approve", step: "", fixed: [], deferred: [] }
    : assess(result, history, files);
  const { open, next } = assessed;
  const verdict = open.length ? "request-changes" : "approve";
  const previous = history.previous;
  const raised = new Set(previous?.raised ?? previous?.open.map((f) => f.path));
  const sinceBlock = previous?.event === "CHANGES_REQUESTED" ? addedLines(delta) : new Set();
  for (const f of open) {
    if (history.open.some((old) => old.id === f.id)) continue;
    if (raised.has(f.path) || sinceBlock.has(f.path + ":" + f.line)) f.again = true;
  }
  const lines = productLines(files);
  const first = previous?.base === pr.base ? previous.first ?? lines : lines;
  const grown = open.length > 0 && lines >= first * 1.5 && lines - first >= 50;
  const recorded = new Map(
    [...(previous?.deferred ?? []), ...assessed.deferred].map(({ key, path, line, title }) => [
      key,
      { key, path, line, title },
    ])
  );
  const same =
    previous &&
    previous.base === pr.base &&
    previous.baseSha === pr.base_sha &&
    previous.open.length === open.length &&
    open.every((f, i) => f.id === previous.open[i].id && f.path === previous.open[i].path);
  // The code of a decline just judged is taken here: only now is it known which line the finding is on.
  const declined = (history.declined ?? []).flatMap((d) => {
    const f = open.find((f) => f.id === d.id);
    return f ? [{ ...d, code: d.code ?? codeAt(textOf(f.path), f.line) }] : [];
  });
  const step = (same && previous.step) || assessed.step;
  const event = partial && !open.length ? "COMMENT" : planReview({ verdict }, mode).event;
  const expected = { APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED", COMMENT: "COMMENTED" }[event];
  const reusable = Boolean(
    !partial &&
      same &&
      !previous.afterPartial &&
      previous.step === step &&
      Boolean(previous.grown) === grown &&
      (open.length || previous.head === pr.head_sha)
  );
  const reuse = reusable && previous.event === expected;
  const reuseFallback =
    reusable && event === "APPROVE" && previous.plannedEvent === "APPROVE" && previous.event === "COMMENTED";
  const state = {
    plannedEvent: event,
    base: pr.base,
    baseSha: pr.base_sha,
    head: pr.head_sha,
    round: history.round,
    open,
    resolutions: assessed.fixed,
    dismissed: history.dismissed,
    declined,
    // The newest comment that this run knew of.
    seen: history.seen,
    next,
    step,
    raised: [...new Set([...raised, ...open.map((f) => f.path)])],
    deferred: [...recorded.values()].slice(-40),
    first,
    lines,
    grown,
  };
  const metadata = partial
    ? partialMarker
    : `<!-- pi-review-v1:${Buffer.from(JSON.stringify(state)).toString("base64")} -->`;
  const cleared = history.dismissed
    .filter((f) => f.by === "second look")
    .map((f) => `<sub>An agent declined finding ${f.id}, “${f.title}”, and a second look cleared it: ${f.reason}</sub>`);
  let visible = [partial ? "⚠️ Incomplete diff. This is not an approval." : "✅ No blocking issues.", ...cleared].join("\n\n");
  if (open.length) {
    const items = open.map((f) => {
      const file = files.find((file) => file.filename === f.path);
      const sha = file.status === "removed" ? pr.base_sha : pr.head_sha;
      const link = `${server}/${repo}/blob/${sha}/${f.path.split("/").map(encodeURIComponent).join("/")}#L${f.line}`;
      const no = declined.find((d) => d.id === f.id);
      const waits = no ? `\n\n> An agent declined this, and it waits for the owner. ${no.judged ? "A second look kept it: " : ""}${no.reason}` : "";
      return `**${f.id}. ${f.title}**  \n[\`${f.path}:${f.line}\`](${link})\n\n${f.cause} ${f.impact} ${f.again ? REMOVE_FIRST : ""}${f.fix}${waits}`;
    });
    visible = [
      partial ? "⚠️ Incomplete diff." : "",
      `**${open.length} ${open.length === 1 ? "issue needs" : "issues need"} attention**`,
      grown
        ? `**Stop before you fix anything.** This PR had ${first} lines of product code at its first review and has ${lines} now, without tests, docs and generated files. Ask its owner to choose: accept the growth, simplify, or remove what was added. Go on only if the owner has already accepted it.`
        : "",
      step,
      ...items,
      ...cleared,
      partial
        ? ""
        : `<sub>Push a fix. An agent that disagrees comments \`@pi agent declines ${open[0].id}: <evidence>\` for one second look, and never dismisses. The owner can \`@pi dismiss ${open[0].id} <reason>\`.</sub>`,
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  const body = `${visible}\n\n${footer("Automated review", model)}\n${REVIEW_MARKER}\n${metadata}\n`;
  if (body.length > 65000) throw Error("Review too large to publish safely");
  const { fixed, deferred } = assessed;
  return { body, visible, state, reuse, reuseFallback, event, verdict, fixed, deferred, lines };
}
