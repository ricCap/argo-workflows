// Orchestration for the PR status action: one run() called from the
// actions/github-script step in action.yml. Reads the status issue (and the
// job's memory in it) and every open PR, applies this run's label changes
// with their warning comments, and rewrites the status issue. All decisions
// live in classify.ts and report.ts.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseOwners } from '../../pr-readiness/classify.ts';
import type { GraphQL } from '../../pr-readiness/contributor.ts';
import type { Config } from '../../pr-readiness/types.ts';
import { STALE_LABEL, assess, lastStaleLabel, nextState, plan } from './classify.ts';
import { fetchOpenPrs } from './fetch.ts';
import { MARKER, TITLE, parseState, renderReport, staleWarning } from './report.ts';
import type { PrFacts } from './types.ts';

// Minimal structural types for the actions/github-script bindings used, so
// the job keeps zero runtime dependencies.
interface Summary {
  addHeading(text: string, level?: number): Summary;
  addRaw(text: string): Summary;
  write(): Promise<unknown>;
}
interface Core {
  info(message: string): void;
  warning(message: string): void;
  summary: Summary;
}
interface Context {
  repo: { owner: string; repo: string };
  payload: { repository?: { default_branch?: string } };
}
interface Octokit {
  graphql: GraphQL;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  paginate(route: unknown, params: Record<string, unknown>): Promise<any[]>;
  rest: {
    issues: {
      listForRepo: unknown;
      create(params: Record<string, unknown>): Promise<{ data: { number: number } }>;
      update(params: Record<string, unknown>): Promise<unknown>;
      addLabels(params: Record<string, unknown>): Promise<unknown>;
      removeLabel(params: Record<string, unknown>): Promise<unknown>;
      createComment(params: Record<string, unknown>): Promise<unknown>;
    };
  };
}

const MERGEABLE_RETRY_MS = 60_000;
// Pause between writes to PRs: GitHub allows about 80 content-creating
// requests a minute, and a burst trips its secondary rate limit.
const WRITE_PAUSE_MS = 1_000;

const here = path.dirname(fileURLToPath(import.meta.url));
const checks = JSON.parse(fs.readFileSync(path.join(here, '../../pr-readiness/checks.config.json'), 'utf8')) as Config;

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export interface Deps {
  sleep(ms: number): Promise<void>;
  now(): Date;
}
const realDeps: Deps = { sleep: (ms) => new Promise((r) => setTimeout(r, ms)), now: () => new Date() };

export async function run(
  { github, context, core }: { github: Octokit; context: Context; core: Core },
  deps: Deps = realDeps
): Promise<void> {
  const { owner, repo } = context.repo;
  const dryRun = process.env.DRY_RUN === 'true';
  const cleanup = process.env.CLEANUP === 'true';
  const now = deps.now();
  // Scheduled runs carry no repository payload; main is this repository's
  // default branch.
  const defaultBranch = context.payload.repository?.default_branch ?? 'main';

  // OWNERS is read from the default branch checkout, never from a PR.
  const ownersYaml = fs.readFileSync('OWNERS', 'utf8');
  const lower = (l: string[]) => new Set(l.map((x) => x.toLowerCase()));
  const approvers = lower(parseOwners(ownersYaml, ['owners', 'approvers']));
  const maintainers = lower(parseOwners(ownersYaml));

  // The status issue is the open issue this workflow created that carries
  // the marker. Only the bot's own issue counts: anyone can paste the marker,
  // and the job's memory is read from it.
  const issues = await github.paginate(github.rest.issues.listForRepo, { owner, repo, state: 'open', creator: 'github-actions[bot]', per_page: 100 });
  const existing = issues.find((i) => !i.pull_request && typeof i.body === 'string' && i.body.includes(MARKER));
  const prevState = parseState(existing?.body, now);

  let prs = await fetchOpenPrs(github.graphql, owner, repo);
  // GitHub computes mergeability lazily: the first read after main moves
  // returns UNKNOWN for many PRs and starts the computation. Read once more
  // after a pause; PRs still UNKNOWN are left alone today (see classify.ts).
  const unknown = prs.filter((pr) => pr.mergeable === 'UNKNOWN').length;
  if (unknown > 0) {
    core.info(`${unknown} PRs have unknown mergeability; reading again in ${MERGEABLE_RETRY_MS / 1000}s`);
    await deps.sleep(MERGEABLE_RETRY_MS);
    prs = await fetchOpenPrs(github.graphql, owner, repo);
  }

  let writes = 0;
  const write = async (what: string, pr: number, call: () => Promise<unknown>): Promise<boolean> => {
    if (writes++ > 0) await deps.sleep(WRITE_PAUSE_MS);
    try {
      await call();
      return true;
    } catch (e) {
      core.warning(`could not ${what} on #${pr}: ${errMessage(e)}`);
      return false;
    }
  };
  const removeLabel = (pr: PrFacts) =>
    write(`remove '${STALE_LABEL}'`, pr.number, () => github.rest.issues.removeLabel({ owner, repo, issue_number: pr.number, name: STALE_LABEL }));

  if (cleanup) {
    // Undo the job: take the stale label off every open PR where a bot (this
    // job, or stale.yaml) put it, so stale.yaml's old rules close none of
    // them. Labels a person added stay.
    const labelled = prs.filter((pr) => pr.labels.includes(STALE_LABEL) && (lastStaleLabel(pr)?.byBot ?? true));
    core.info(`cleanup${dryRun ? ' (dry run, not applied)' : ''}: ${labelled.length} PRs`);
    for (const pr of labelled) {
      core.info(`  remove '${STALE_LABEL}' from #${pr.number}`);
      if (!dryRun) await removeLabel(pr);
    }
    return;
  }

  const assessments = prs.map((pr) => assess(pr, { now, defaultBranch, checks, approvers, maintainers, state: prevState }));
  core.info(`assessed ${assessments.length} open PRs`);
  const todo = plan(assessments, prevState);
  core.info(
    `label changes${dryRun ? ' (dry run, not applied)' : ''}: ${todo.add.length} to add (${todo.add.filter((x) => x.warn).length} with a warning), ` +
      `${todo.remove.length} to remove, ${todo.queued.length} queued for a later run`
  );

  // Warnings posted this run, remembered even if the label then fails, so a
  // PR is never warned twice for the same spell.
  const warnedNow: number[] = [];
  try {
    if (!dryRun) {
      for (const { a, warn } of todo.add) {
        // Comment before labelling: stale.yaml counts an update after the
        // label as activity and would take the label straight off.
        if (warn) {
          const ok = await write('post the warning', a.pr.number, () =>
            github.rest.issues.createComment({ owner, repo, issue_number: a.pr.number, body: staleWarning(a) })
          );
          if (!ok) continue;
          warnedNow.push(a.pr.number);
        }
        const ok = await write(`add '${STALE_LABEL}'`, a.pr.number, () =>
          github.rest.issues.addLabels({ owner, repo, issue_number: a.pr.number, labels: [STALE_LABEL] })
        );
        if (ok) {
          a.pr.labels.push(STALE_LABEL);
          a.pr.labelEvents.push({ label: STALE_LABEL, at: now, byBot: true });
        }
      }
      for (const a of todo.remove) {
        if (await removeLabel(a.pr)) a.pr.labels = a.pr.labels.filter((l) => l !== STALE_LABEL);
      }
    }
  } finally {
    // Always save the report and the memory, even if a write above threw:
    // losing the record of a warning would mean warning again tomorrow.
    const state = nextState(prevState, assessments, now, warnedNow);
    const body = renderReport(assessments, `${owner}/${repo}`, now, { plan: todo, dryRun, state });
    if (existing) {
      if (existing.body !== body) {
        await github.rest.issues.update({ owner, repo, issue_number: existing.number, body });
      }
      core.info(`updated status issue #${existing.number}`);
    } else {
      const { data } = await github.rest.issues.create({ owner, repo, title: TITLE, body });
      core.info(`created status issue #${data.number}; pin it in the repository's issue list`);
    }
  }
}
