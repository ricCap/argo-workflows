# PR status job

> [!NOTE]
> **Disabled.** [`pr-status.yaml`](../../workflows/pr-status.yaml), [`pr-reopen.yaml`](../../workflows/pr-reopen.yaml) and the related lines in [`stale.yaml`](../../workflows/stale.yaml) are commented out until the maintainers agree on the rules and label names below. See [Enabling](#enabling).

A local composite action, run daily by [`pr-status.yaml`](../../workflows/pr-status.yaml), that keeps open pull requests moving. It does two things:

1. **Labels PRs that have waited on their author for 14 days** with `problem/inactive`. [`stale.yaml`](../../workflows/stale.yaml) then marks a labelled PR `problem/stale` after 14 more days without updates and closes it 14 days after that. A PR whose author goes quiet is labelled at about 14 days, stale at about 28 and closed at about 42. Any push or comment pushes those dates back.
2. **Rewrites one "PR Status Report" issue**, in the style of Renovate's Dependency Dashboard: PRs ready to merge, PRs awaiting review, PRs whose CI needs approval, and PRs a maintainer should look at before anything closes them.

## Rules

Bots' PRs are ignored. For every other open PR, in this order:

| PR | Section | Labelled `problem/inactive` |
|---|---|---|
| Not waiting on its author, approved, covered checks green | Ready to merge | no |
| Not waiting on its author, covered checks green, no assignee, no review from an OWNERS owner or approver | Awaiting review | no |
| Waiting on its author, who was active in the last 14 days | Not listed | no |
| Waiting on its author and labelled `lifecycle/keep-open`, not targeting `main`, by an OWNERS member, or assigned | Exempt (collapsed) | no |
| Waiting on its author, no linked issue | Needs maintainer review before closing | no |
| Waiting on its author, fixes a linked issue | Labelled (collapsed) | **yes** |

**Waiting on its author** means any of:

- a draft;
- a merge conflict;
- changes requested, with no commit, comment or review from the author since;
- a failing covered check: the readiness bot's list in [`checks.config.json`](../../pr-readiness/checks.config.json) (lint, codegen, UI, build, docs, title, feature file, DCO);
- failing unit or E2E tests **and** the author idle for 30+ days. Tests are flaky, so on their own they are only a note.

**Covered checks green** means none failing and none still running, and no merge conflict. A PR with no check runs at all counts as green: GitHub drops the check runs of old PRs, so missing CI says nothing about the PR.

**Linked issue** means GitHub's own link: a closing keyword (`Fixes #123`) in the PR body, or an issue linked in the sidebar. A `Fixes #123` in the title does not count.

**Idle** means days since the author's latest commit, comment or review (or the PR's creation). Comments by others and by bots do not count.

The job adds or removes the label only when a PR's state changes. Re-applying it every day would count as an update, and stale.yaml would never see the PR go quiet.

The job also leaves the label alone while a PR's covered checks are still running or GitHub hasn't worked out whether it conflicts with `main`. GitHub computes mergeability lazily, so the first read after `main` moves returns `UNKNOWN` for many PRs. The job reads all PRs a second time after a minute, and any PR still `UNKNOWN` is skipped until the next day. Without this, the label would come off and go back on, and every change would reset stale.yaml's count.

## Labels

| Label | Set by | Meaning |
|---|---|---|
| `problem/inactive` | this job | Waiting on the author for 14+ days; stale.yaml's clock is running. Removed as soon as the author acts again, the PR stops waiting on its author, or it becomes exempt. |
| `lifecycle/keep-open` | maintainers | Never labelled, never closed. Also in stale.yaml's `exempt-pr-labels`. |
| `solution/inactive` | stale.yaml (`close-pr-label`) | Closed for inactivity. Lets the author reopen it with `/reopen`. |

Assigned PRs are exempt both here and in stale.yaml (`exempt-all-pr-assignees`).

## Reopening

GitHub only lets people without write access reopen a PR they closed themselves. [`pr-reopen.yaml`](../../workflows/pr-reopen.yaml) reopens a PR when its author comments exactly `/reopen`, but only if it carries `solution/inactive`. It removes `solution/inactive`, `problem/stale` and `problem/inactive`; the next daily run labels it again if it is still waiting on its author.

## The status issue

- Found by the hidden `<!-- pr-status-report -->` marker in an open issue created by `github-actions[bot]`; created when there is none. Pin it by hand after the first run.
- Edited in place, and only when its text changed. Editing an issue body notifies no one.
- **No mentions, no backlinks.** Authors appear as profile links (which notify no one), PR and issue links go through `redirect.github.com` (as Renovate does), and `@` and `#` in titles are broken up with a zero-width space. A plain `#123` or `github.com/…/pull/123` would add a "mentioned this" event to every listed PR on every edit, which also counts as activity for stale.yaml.
- Layout: a row of count badges, then Ready to merge, Awaiting review (grouped by how long the PR has waited, oldest group open) and Needs a maintainer, with Inactive and Exempt collapsed. Idle time shows as 🟢 under a month, 🟡 1–3 months, 🟠 3–12 months, 🔴 over a year.
- The badges are static [shields.io](https://shields.io/badges/static-badge) images. Only a label and a count go into each URL, and GitHub's image proxy fetches them, so readers never contact shields.io. GitHub renders no inline SVG or `data:` images in issues, so the job cannot draw them itself. Only the Inactive badge is a link, to the open PRs labelled `problem/inactive`: GitHub's issue page doesn't scroll to anchors in an issue body, and the other sections have no label to filter on.
- Kept under GitHub's 65,536-character limit by showing fewer rows, with a note saying how many were left out. The collapsed Exempt and Inactive tables are cut first and Needs a maintainer last.

## Security model

- Runs on a schedule from the **default branch's** workflow definition and checkout. It never checks out or runs PR code.
- PR titles and labels are attacker-controlled: they are only escaped into Markdown table cells, never put into shell or scripts.
- `permissions: {}` at the top; the job grants `contents: read`, `pull-requests: write` (labels) and `issues: write` (the status issue). No secrets beyond `GITHUB_TOKEN`.
- `pr-reopen.yaml` compares the comment body and logins in the job's `if`; it never runs comment text.

## Dry run

Set the action's `dry-run` input to `"true"` in `pr-status.yaml` to write the label changes it would make and the issue body to the job's step summary, without labelling anything or touching the issue.

## Enabling

1. Agree the rules and label names with the maintainers, and create the three labels.
2. In `pr-status.yaml`, replace `workflow_call` with the commented `schedule` (and `workflow_dispatch`) triggers. Run it once with `dry-run: "true"` and check the summary.
3. In `stale.yaml`, switch to the commented `any-of-labels` and uncomment `exempt-pr-labels`, `exempt-all-pr-assignees`, `close-pr-label` and the new `close-pr-message`.
4. In `pr-reopen.yaml`, replace `workflow_call` with the commented `issue_comment` trigger.
5. Before the first real run, check PRs that already carry `problem/stale` or `problem/old draft`: stale.yaml keeps closing them under the old rules.

`workflow_call` is only a placeholder that keeps the disabled files valid workflows: nothing calls them, so they never run.

## The action

[`action.yml`](action.yml) is a composite action with two inputs: `github-token` (default `github.token`; needs `pull-requests: write` and `issues: write`) and `dry-run` (default `"false"`). It runs `main.ts` through `actions/github-script`, so the caller must check out the default branch first: the action reads `OWNERS` and the readiness bot's `checks.config.json` from the workspace.

It is composite rather than a JavaScript (`node24`) action on purpose. A JavaScript action needs `@actions/core` and Octokit at runtime, bundled into a `dist/` that has to be rebuilt and committed on every change; this way there are no runtime dependencies and nothing compiled in the repository, as with [the readiness bot](../../pr-readiness/README.md).

## Code & local development

TypeScript (ESM), run through Node 24's type stripping, with no runtime dependencies. It imports the readiness bot's check classification and OWNERS parsing. `main.ts` is the entry point; the decisions are in `classify.ts` (sections and labels) and `report.ts` (the issue body), and `fetch.ts` turns one paged GraphQL query into `PrFacts`. [`pr-status-test.yaml`](../../workflows/pr-status-test.yaml) type-checks and unit-tests it on every PR that touches this directory or the readiness bot.

```sh
cd .github/actions/pr-status
npm ci
npm run typecheck   # tsc --noEmit
npm test            # node --test test/*.test.ts
```
