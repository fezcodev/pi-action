import { decodeReport } from "./format.mjs";
import { footer } from "../lib/common.mjs";
import { REVIEW_MARKER, parseResult, planReview } from "./review.mjs";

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
    if (previous && Date.parse(comment.created_at) < Date.parse(previous.submitted)) continue;
    const command = parseCommand(comment.body);
    let reason;
    if (!comment.id || comment.updated_at !== comment.created_at)
      reason = "Edited or unidentified comment. Post a new command.";
    else if (!command) reason = "Expected @pi dismiss followed by finding numbers or all, then a reason on the same line.";
    else if (previous?.afterPartial) reason = "The last review was incomplete. Wait for a complete review.";
    else if (!open.length) reason = "No open findings from a complete review.";
    else if (!(Date.parse(comment.created_at) > Date.parse(previous.submitted))) reason = "Comment must follow the review.";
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

function line(value, max = 600) {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\r\n\x00]|<!--/.test(value)) {
    throw Error("Expected a concise, nonempty single-line finding field");
  }
  return value.trim();
}

// Reviewer, synthesizer, apply and offline replay all use this contract.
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
      return {
        id: retain ? prior.id : next++,
        ...(change ? { change } : {}),
        key,
        path,
        line: item.line,
        title: line(item.title, 140),
        impact: line(item.impact),
        cause: line(item.cause),
        fix: line(item.fix),
      };
    })
    .sort((a, b) => a.id - b.id);
  if (pending.size) throw Error("Each prior blocker must be retained or explicitly fixed");
  if ((verdict === "approve") !== !open.length) throw Error("Verdict conflicts with findings");
  const recurring = open.length && open.every((f) => history.open.some((old) => old.id === f.id));
  const step = history.past_cap && recurring && data.step ? line(data.step, 400) : "";
  return { open, next, verdict, step, fixed };
}

export function publication({ history, pr, files, result, mode, partial, repo, model, advisories = [], server = "https://github.com" }) {
  const assessed = assess(result, history, files);
  const { open, next, verdict } = assessed;
  const previous = history.previous;
  const same =
    previous &&
    previous.base === pr.base &&
    previous.baseSha === pr.base_sha &&
    previous.open.length === open.length &&
    open.every((f, i) => f.id === previous.open[i].id && f.path === previous.open[i].path);
  const step = (same && previous.step) || assessed.step;
  const event = partial && !open.length ? "COMMENT" : planReview({ verdict }, mode).event;
  const expected = { APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED", COMMENT: "COMMENTED" }[event];
  const reusable = Boolean(
    !partial &&
      same &&
      !previous.afterPartial &&
      previous.step === step &&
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
    next,
    step,
  };
  const metadata = partial
    ? partialMarker
    : `<!-- pi-review-v1:${Buffer.from(JSON.stringify(state)).toString("base64")} -->`;
  let visible = partial ? "⚠️ Incomplete diff. This is not an approval." : "✅ No blocking issues.";
  if (open.length) {
    const items = open.map((f) => {
      const file = files.find((file) => file.filename === f.path);
      const sha = file.status === "removed" ? pr.base_sha : pr.head_sha;
      const link = `${server}/${repo}/blob/${sha}/${f.path.split("/").map(encodeURIComponent).join("/")}#L${f.line}`;
      return `**${f.id}. ${f.title}**  \n[\`${f.path}:${f.line}\`](${link})\n\n${f.cause} ${f.impact} ${f.fix}`;
    });
    visible = [
      partial ? "⚠️ Incomplete diff." : "",
      `**${open.length} ${open.length === 1 ? "issue needs" : "issues need"} attention**`,
      step,
      ...items,
      partial
        ? ""
        : `<sub>Push a fix, or leave a PR comment like \`@pi dismiss ${open[0].id} Already tracked separately\` with your reason.</sub>`,
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  // Notes never enter the checkpoint, verdict, or dismissal numbering.
  if (!Array.isArray(advisories) || advisories.length > 2) throw Error("Invalid advisory list");
  if (!partial && !previous && advisories.length) {
    const notes = advisories.map(({ path, line: number, text }) => {
      if (!files.some((f) => f.filename === path) || !Number.isSafeInteger(number) || number < 1)
        throw Error("Invalid advisory location");
      const plain = line(text, 240).replace(/[\\`*_~[\]<>@!|]/g, "\\$&");
      const location = line(path, 500).replaceAll("`", "′");
      return `- \`${location}:${number}\` — ${plain}`;
    });
    visible += "\n\n**Non-blocking**\n\n" + notes.join("\n");
  }
  const body = `${visible}\n\n${footer("Automated review", model)}\n${REVIEW_MARKER}\n${metadata}\n`;
  if (body.length > 65000) throw Error("Review too large to publish safely");
  return { body, visible, state, reuse, reuseFallback, event, verdict, fixed: assessed.fixed };
}
