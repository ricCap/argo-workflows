# PR status job

> [!NOTE]
> **Dry run.** [`pr-status.yaml`](../../workflows/pr-status.yaml) runs daily but changes no PR: it only updates the status issue, which lists the label changes it would make. The labels, warnings and closing described below start only once it is enabled. [`pr-reopen.yaml`](../../workflows/pr-reopen.yaml) is disabled and [`stale.yaml`](../../workflows/stale.yaml) is unchanged. See [Enabling](#enabling).

A local composite action, run daily by [`pr-status.yaml`](../../workflows/pr-status.yaml), that keeps open pull requests moving. It does two things:

1. **Marks PRs stale.** A PR that has been waiting on its author for 14 days is listed as Inactive. At 28 days the job adds `problem/stale` and posts a warning comment. [`stale.yaml`](../../workflows/stale.yaml) closes it 14 days later, at 42 days at the earliest (any update to the PR restarts those 14 days), and labels it `solution/stale`. Any push, comment or review by the author starts the clock again.
2. **Rewrites one "PR Status Report" issue**, in the style of Renovate's Dependency Dashboard: PRs ready to merge, PRs awaiting review, and PRs a maintainer should look at before anything closes them.

`problem/stale` is the only lifecycle label. Once enabled, stale.yaml never marks PRs stale itself (`days-before-pr-stale: -1`): it only closes PRs that carry the label. So a PR is closed only if this job's rules flagged it, or a maintainer added the label by hand.

## Rules

Bots' PRs are ignored. For every other open PR, in this order:

| PR | Section | Marked `problem/stale` |
|---|---|---|
| Not waiting on its author, approved | Ready to merge | no |
| Not waiting on its author, no assignee, no review from an OWNERS owner or approver | Awaiting review | no |
| Not waiting on its author, otherwise | Not listed (in review) | no |
| Covered checks running or mergeability unknown, and the answer could change the row | Not listed (pending) | left as it is |
| Waiting on its author for under 14 days | Not listed | no |
| Waiting 14+ days, labelled `lifecycle/keep-open` or not targeting `main` | Exempt (collapsed) | no |
| Waiting 14+ days, no linked issue | Needs a maintainer before closing | no |
| Waiting 14+ days, fixes a linked issue | Inactive (collapsed) | **yes**, at 28 days |

Approved PRs, never-reviewed PRs, assigned PRs and PRs by OWNERS members follow the same rules: what matters is whether the PR is waiting on its author.

**Waiting on its author** means any of:

- a draft;
- a merge conflict;
- changes requested by someone in [`OWNERS`](../../../OWNERS) (owners, approvers or reviewers), in their latest review, with no push, comment or review from the author since;
- a failing covered check, counting only the latest run of each: the readiness bot's list in [`checks.config.json`](../../pr-readiness/checks.config.json) (lint, codegen, UI, build, docs, title, feature file, DCO);
- the readiness bot's `problem/bot-not-ready` label, when no covered check is failing or running. It stands for what this job can't see: an incomplete PR description, or a failure whose check runs GitHub has since dropped.

Failing unit or E2E tests never count: they are flaky, so they are only a note. A PR with no check runs at all counts as green: GitHub drops the check runs of old PRs, so missing CI says nothing about the PR. CI that a first-time contributor's PR needs a maintainer to approve is a note in Awaiting review.

**The clock** runs from when the PR started waiting on its author, which is the earliest of its current reasons:

- changes requested: the time of the review;
- a merge conflict or a failing check: the first day this job saw it (GitHub does not record when either started; the job remembers, see [State](#state));
- `problem/bot-not-ready`: when the label was last added;
- a draft: the author's last activity, or when it was made a draft if that is later.

It never starts before the author's last activity or the PR's last reopening. Dates in the future (a commit with a wrong clock) count as now.

**Author activity** is the PR's creation, the author's comments and reviews, a force-push by the author, and the author's commits among the latest 20, dated by when they were pushed (the first check suite a push started on them), or by their own date if there is no such suite. Editing or reopening a PR runs the title and feature checks again, so once GitHub has deleted the push's own suites such a run can date a push too late, which only delays a warning. Comments by others and by bots do not count.

**Linked issue** means GitHub's own link: a closing keyword (`Fixes #123`) in the PR body, or an issue linked in the sidebar. A `Fixes #123` in the title does not count.

## The label

The job adds or removes the label only when a PR's state changes. Adding it where it already is would change nothing, but taking it off and on again would restart stale.yaml's 14 days.

- **Added** to an Inactive PR at 28 days, after the warning comment (the comment first, so a PR is never labelled without its warning).
- **Kept** while the PR stays Inactive, even under 28 days: PRs stale.yaml marked before the job was enabled keep it if they still qualify.
- **Removed** from every other PR it or stale.yaml added it to: one that is no longer waiting on its author, under 14 days, exempt, or without a linked issue.
- **Left alone** while a PR's covered checks are still running or GitHub hasn't worked out whether it conflicts with `main`. GitHub computes mergeability lazily, so the first read after `main` moves returns `UNKNOWN` for many PRs: the job reads all PRs a second time after a minute, and for any PR still `UNKNOWN` it decides nothing until the next day, unless what it does know already settles the row.

**A label a person added is never removed by the job.** The PR's timeline says who added `problem/stale` last: if it was a person, the job leaves it. The exception is a label added so long ago that it is not among the PR's latest 100 events: nobody can tell who added it, so it is treated as the job's own. A maintainer can therefore close any PR not labelled `lifecycle/keep-open` in 14 days, even one this job would never flag: **comment first saying why, then add the label**. A comment after the label counts as an update and stale.yaml takes the label off.

**One warning per spell of waiting.** The job remembers each warning. If someone other than the author comments, stale.yaml takes the label off; the job puts it back the next day without a second warning, and stale.yaml's 14 days start again. Once the author acts or the PR is reopened, the next time it is waiting 28 days it is warned again.

**At most 10 warnings a run**, the longest-waiting PRs first; the rest are warned on later days, and the report says so. Writes to PRs are a second apart. Putting the label back without a warning is not capped.

## Labels

| Label | Set by | Meaning |
|---|---|---|
| `problem/stale` | this job, or a maintainer by hand | Closes in 14 days unless the PR is updated. stale.yaml removes it on any update. |
| `lifecycle/keep-open` | maintainers | Never marked stale, never closed. Also in stale.yaml's `exempt-pr-labels`. |
| `solution/stale` | stale.yaml (`close-pr-label`) | Closed for inactivity. Lets the author reopen it with `/reopen`. |

## Reopening

GitHub only lets people without write access reopen a PR they closed themselves. [`pr-reopen.yaml`](../../workflows/pr-reopen.yaml) reopens a PR when its author comments exactly `/reopen`, but only if it carries `solution/stale`. GitHub refuses to reopen a PR whose branch was deleted or force-pushed since it closed: the workflow run then fails, and the author gets no reply. It removes `solution/stale` and `problem/stale`. Reopening restarts the clock, so the PR is warned again only after another 28 days waiting on its author.

## The status issue

- Found by the hidden `<!-- pr-status-report -->` marker in an open issue created by `github-actions[bot]`; created when there is none. Pin it by hand after the first run.
- Edited in place, and only when its text changed. Editing an issue body notifies no one.
- **No mentions, no backlinks.** Authors appear as profile links (which notify no one), PR and issue links go through `redirect.github.com` (as Renovate does). Titles are escaped: no HTML, links, images, code or emphasis, `@` and `#` broken up with a zero-width space, as are `GH-123` and URLs. A plain `#123` or `github.com/…/pull/123` would add a "mentioned this" event to every listed PR on every edit, which also counts as activity for stale.yaml.
- Layout: a row of count badges, then Ready to merge, Awaiting review (grouped by idle time, oldest group open) and Needs a maintainer, with Inactive, this run's label changes and Exempt collapsed. Ages show as 🟢 under a month, 🟡 1–3 months, 🟠 3–12 months, 🔴 over a year.
- The badges are static [shields.io](https://shields.io/badges/static-badge) images. Only a label and a count go into each URL, and GitHub's image proxy fetches them, so readers never contact shields.io. Only the Closing badge is a link, to the open PRs labelled `problem/stale`: GitHub's issue page doesn't scroll to anchors in an issue body. Active counts the PRs in no other section: in review, waiting on their author for under 14 days, or waiting for GitHub's checks, so the section badges add up to every open PR except bots'. Closing counts every PR that will close, including ones a maintainer labelled by hand, and not those labelled `lifecycle/keep-open`.
- Kept under GitHub's 65,536-character limit by showing fewer rows, with a note saying how many were left out. The collapsed tables are cut first and Needs a maintainer last.

## State

What the job must remember between runs is kept in a hidden `<!-- pr-status-state {…} -->` comment at the end of the status issue: for each PR, the first day it saw a merge conflict or a failing check, and when it last warned it. A blocker that clears is forgotten, so its clock starts again if it comes back. If the block is missing or malformed, the job reads it as empty: every conflict and failure then counts from today, which delays warnings. The job also forgets which PRs it warned, so it may warn a second time one whose label is no longer on. On a PR that already carries a stale label a bot added since the author last acted, it counts from 28 days before the label instead, so losing the state never takes a label off. The issue is written even if a label change fails, so a warning is never forgotten.

## Security model

- Runs on a schedule from the **default branch's** workflow definition and checkout. It never checks out or runs PR code.
- PR titles and labels are attacker-controlled: they are only escaped into Markdown table cells, never put into shell or scripts.
- The warning comment carries no PR-controlled text: only dates, the reasons the job computed and check names from `checks.config.json`.
- The state is read only from the issue `github-actions[bot]` created, and only dates are accepted from it.
- `permissions: {}` at the top; the job grants `contents: read`, `pull-requests: read` (`write` once enabled, for labels and warning comments), `issues: write` (the status issue), `checks: read` and `actions: read` (which event started a check suite, to date pushes). No secrets beyond `GITHUB_TOKEN`.
- `pr-reopen.yaml` compares the comment body and logins in the job's `if`; it never runs comment text.

## Dry run

Every run, scheduled or manual, is a dry run until enabled: no labels or comments, but the status issue is updated, with a banner and the label changes the job would make, so maintainers can report false positives. Once enabled, a manual run (`workflow_dispatch`) has a `dry-run` box, ticked by default.

## Enabling

1. Let the dry run go for a few days and check its "Label changes" list. Create `lifecycle/keep-open` and `solution/stale` (`problem/stale` exists).
2. In one PR:
   - in `pr-status.yaml`, uncomment the `workflow_dispatch` inputs, replace `dry-run: 'true'` with the two commented lines below it, and change `pull-requests: read` to `write`;
   - in `stale.yaml`, add to the `actions/stale` step:

     ```yaml
     days-before-pr-stale: -1 # the PR status job marks PRs stale, with its own warning; this only closes them
     exempt-pr-labels: 'lifecycle/keep-open'
     close-pr-label: 'solution/stale' # lets pr-reopen.yaml tell inactivity closes apart
     ```

     and replace its `close-pr-message` with:

     ```yaml
     close-pr-message: >
       This PR has been closed because it was waiting on its author for 6 weeks.
       Nothing is lost: to pick it up again, comment `/reopen` and push your changes.
     ```

   - in `pr-reopen.yaml`, replace `workflow_call` with the commented `issue_comment` trigger;
   - in `docs/CONTRIBUTING.md`, update "Staleness" (it describes stale.yaml's rules for PRs) and add `/reopen` to "Automated actions".

   From then on stale.yaml no longer marks PRs carrying `problem/more information needed`, `problem/old draft` or `problem/bot-not-ready`. `problem/bot-not-ready` still counts, through this job; `problem/old draft` can be retired.

`workflow_call` is only a placeholder that keeps `pr-reopen.yaml` a valid workflow: nothing calls it, so it never runs.

## Undoing it

While it is a dry run, revert the PR that added it and close the status issue: no PR was changed. Once enabled:

1. Run the workflow by hand with `cleanup` ticked and `dry-run` unticked. It only removes `problem/stale` from open PRs, so stale.yaml closes none of them. Labels a person added stay.
2. Revert the enabling PR before the next daily run (01:00 UTC), which would otherwise add the labels again. This returns the job to a dry run that changes no PR.
3. To stop it altogether, delete `pr-status.yaml` and close the status issue.

## The action

[`action.yml`](action.yml) is a composite action with two inputs: `dry-run` (default `"true"`) and `cleanup` (default `"false"`). It runs `main.ts` through `actions/github-script`, so the caller must check out the default branch first: the action reads `OWNERS` and the readiness bot's `checks.config.json` from the workspace.

It is composite rather than a JavaScript (`node24`) action on purpose. A JavaScript action needs `@actions/core` and Octokit at runtime, bundled into a `dist/` that has to be rebuilt and committed on every change; this way there are no runtime dependencies and nothing compiled in the repository, as with [the readiness bot](../../pr-readiness/README.md).

## Code & local development

TypeScript (ESM), run through Node 24's type stripping, with no runtime dependencies. It imports the readiness bot's check classification, OWNERS parsing and label name. `main.ts` is the entry point; the decisions are in `classify.ts` (sections, the clock, labels, the state) and `report.ts` (the issue body), and `fetch.ts` turns one paged GraphQL query into `PrFacts`. [`pr-status-test.yaml`](../../workflows/pr-status-test.yaml) type-checks and unit-tests it on every PR that touches this directory or the readiness bot.

```sh
cd .github/actions/pr-status
npm ci
npm run typecheck   # tsc --noEmit
npm test            # node --test test/*.test.ts
```
