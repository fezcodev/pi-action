# Security policy

## Reporting a vulnerability

Report vulnerabilities privately through GitHub: **Security → Report a vulnerability** on this
repository. Do not open a public issue for a security problem.

Include the affected version or commit, the workflow configuration, and what an attacker can reach
(the gateway key, a GitHub token, write access to the repository). You will get an acknowledgement
within a few days.

## Supported versions

Fixes land on `main` and ship in the next `v1.x.y` release, and the floating `v1` tag moves to it.
Older tags are not patched.

## Trust model

- Run the action on `pull_request`, never on `pull_request_target` with the PR's code checked out,
  and gate jobs that receive credentials to same-repository PRs
  (`github.event.pull_request.head.repo.full_name == github.repository`), as the examples do.
  Private repositories can opt into sending secrets to fork PR workflows, so the trigger alone is
  not the boundary.
- The agent can read its own process environment, which holds the gateway key. The runner redacts
  the key and the agent's GitHub token from the transcript, outputs, step summary and stderr, but a
  model can re-encode a value it has seen.
- `pr-review` gives the agent read-only tools and no write token. A separate step mints or uses the
  posting token after the agent exits.
- The checklist reader of `pr-review-fusion` has one more tool, `write_notes`. It replaces the text of one file, at most 20 KB, in
  the run's temporary folder. The action sets the path; the model cannot choose it, and the tool follows no link. So text in a pull request
  that steers this reader can change these notes, and what the reader reports, which the verifier checks like any other claim. No step runs or reads the file, and it is deleted when the reader ends.
- `private-programs` gives a review copies of other private repositories. The action refuses them unless GitHub says that the
  reviewed repository is private. The keys reach only the step that fetches the copies. Never store such a key in a public repository.
- Pin a full tag or commit SHA in workflows where a change to this action must not reach your CI
  without review.
