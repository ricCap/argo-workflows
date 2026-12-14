// Orchestration for the PR status action: one run() called from the
// actions/github-script step in action.yml. Reads every open PR, syncs
// the inactive label, and rewrites the status issue. All decisions live in
// classify.ts and report.ts.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseOwners } from '../../pr-readiness/classify.ts';
import type { GraphQL } from '../../pr-readiness/contributor.ts';
import type { Config } from '../../pr-readiness/types.ts';
import { INACTIVE_LABEL, assess, labelChange } from './classify.ts';
import { fetchOpenPrs } from './fetch.ts';
import { MARKER, TITLE, renderReport } from './report.ts';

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
    };
  };
}

const MERGEABLE_RETRY_MS = 60_000;

const here = path.dirname(fileURLToPath(import.meta.url));
const checks = JSON.parse(fs.readFileSync(path.join(here, '../../pr-readiness/checks.config.json'), 'utf8')) as Config;

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export async function run({ github, context, core }: { github: Octokit; context: Context; core: Core }): Promise<void> {
  const { owner, repo } = context.repo;
  const dryRun = process.env.DRY_RUN === 'true';
  const now = new Date();
  // Scheduled runs carry no repository payload; main is this repository's
  // default branch.
  const defaultBranch = context.payload.repository?.default_branch ?? 'main';

  // OWNERS is read from the default branch checkout, never from a PR.
  const ownersYaml = fs.readFileSync('OWNERS', 'utf8');
  const approvers = new Set(parseOwners(ownersYaml, ['owners', 'approvers']).map((l) => l.toLowerCase()));

  let prs = await fetchOpenPrs(github.graphql, owner, repo);
  // GitHub computes mergeability lazily: the first read after main moves
  // returns UNKNOWN for many PRs and starts the computation. Read once more
  // after a pause; PRs still UNKNOWN are left alone today (see classify.ts).
  const unknown = prs.filter((pr) => pr.mergeable === 'UNKNOWN').length;
  if (unknown > 0) {
    core.info(`${unknown} PRs have unknown mergeability; reading again in ${MERGEABLE_RETRY_MS / 1000}s`);
    await new Promise((resolve) => setTimeout(resolve, MERGEABLE_RETRY_MS));
    prs = await fetchOpenPrs(github.graphql, owner, repo);
  }
  const assessments = prs.map((pr) => assess(pr, { now, defaultBranch, checks, ownersYaml, approvers }));
  core.info(`assessed ${assessments.length} open PRs`);

  // Label sync. Best-effort per PR: one failure never stops the report.
  const changes: string[] = [];
  for (const a of assessments) {
    const change = labelChange(a);
    if (change === null) continue;
    changes.push(`${change} #${a.pr.number} (${a.section}: ${a.waitingOnAuthor.join('; ') || 'not waiting on author'})`);
    if (dryRun) continue;
    try {
      if (change === 'add') {
        await github.rest.issues.addLabels({ owner, repo, issue_number: a.pr.number, labels: [INACTIVE_LABEL] });
        a.pr.labels.push(INACTIVE_LABEL);
      } else {
        await github.rest.issues.removeLabel({ owner, repo, issue_number: a.pr.number, name: INACTIVE_LABEL });
        a.pr.labels = a.pr.labels.filter((l) => l !== INACTIVE_LABEL);
      }
    } catch (e) {
      core.warning(`could not ${change} '${INACTIVE_LABEL}' on #${a.pr.number}: ${errMessage(e)}`);
    }
  }
  core.info(`label changes${dryRun ? ' (dry run, not applied)' : ''}: ${changes.length}`);
  for (const c of changes) core.info(`  ${c}`);

  const body = renderReport(assessments, `${owner}/${repo}`, now);

  if (dryRun) {
    await core.summary
      .addHeading('PR status — dry run', 3)
      .addRaw(`Label changes that would be made: ${changes.length}\n\n`)
      .addRaw(changes.map((c) => `- ${c}`).join('\n') + '\n\n')
      .addRaw('#### Status issue body\n\n' + body + '\n')
      .write();
    return;
  }

  // The status issue is the open issue this workflow created that carries
  // the marker. Only the bot's own issue counts: anyone can paste the marker.
  const issues = await github.paginate(github.rest.issues.listForRepo, { owner, repo, state: 'open', creator: 'github-actions[bot]', per_page: 100 });
  const existing = issues.find((i) => !i.pull_request && typeof i.body === 'string' && i.body.includes(MARKER));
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
