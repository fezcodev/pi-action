import { execFileSync } from "node:child_process";

// GitHub returns the full revision text for these PRs, newest first. Never backdate today's body.
export function revisions({ createdAt, lastEditedAt, body, userContentEdits: edits }) {
  const rows = edits.nodes.map((node) => ({ at: node?.editedAt, body: node?.diff }));
  if (!rows.length && !lastEditedAt) rows.push({ at: createdAt, body });
  rows.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const normalize = (s) => s.replaceAll("\r\n", "\n").trim();
  if (
    edits.pageInfo.hasNextPage ||
    rows[0]?.at !== createdAt ||
    rows.at(-1)?.at !== (lastEditedAt ?? createdAt) ||
    rows.some(
      (r, i) => typeof r.body !== "string" || !Number.isFinite(Date.parse(r.at)) || (i && r.at === rows[i - 1].at)
    ) ||
    normalize(rows.at(-1).body) !== normalize(body)
  )
    throw Error("Incomplete or ambiguous PR description history");
  return rows;
}

export function githubDescriptions(repo, number) {
  const [owner, name] = repo.split("/");
  if (!Number.isSafeInteger(number) || number < 1) throw Error("Expected a fixture PR number");
  const query =
    "query($owner:String!, $name:String!, $number:Int!) { repository(owner:$owner, name:$name) { pullRequest(number:$number) { createdAt lastEditedAt body userContentEdits(first:100) { pageInfo { hasNextPage } nodes { editedAt diff } } } } }";
  let pr;
  try {
    const raw = execFileSync(
      "gh",
      [
        "api",
        "graphql",
        "-f",
        "query=" + query,
        "-f",
        "owner=" + owner,
        "-f",
        "name=" + name,
        "-F",
        "number=" + number,
      ],
      { encoding: "utf8", stdio: "pipe", maxBuffer: 16 * 1024 * 1024 }
    );
    pr = JSON.parse(raw).data.repository.pullRequest;
    if (!pr) throw Error();
  } catch {
    throw Error("Could not read PR revision history with gh");
  }
  return revisions(pr);
}
