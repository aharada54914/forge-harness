// Reruns the CI jobs that GitHub ended because no hosted runner picked them up. A job that started is never rerun.
import assert from 'node:assert/strict';

const MAX_ATTEMPTS = 6;
const MAX_RUN_PAGES = 10;
const MAX_JOB_PAGES = 50;
const DAY = 24 * 60 * 60 * 1000;
const PASSED = ['success', 'skipped', 'neutral'];

const neverStarted = job => job.conclusion === 'cancelled' && job.runner_id === 0 && job.steps.length === 0;

/** An older run is out of date, and rerunning it would cancel the newest one of the same pull request. */
function newestPerBranch(runs) {
  const newest = new Map();
  for (const run of runs) {
    const key = JSON.stringify([run.event, run.head_repository?.id, run.head_branch]);
    if (!(newest.get(key)?.run_number > run.run_number)) newest.set(key, run);
  }
  return [...newest.values()];
}

async function allPages(api, buildPath, field, maxPages) {
  const items = [];
  let expected;
  for (let page = 1; page <= maxPages; page++) {
    const body = await api('GET', buildPath(page));
    const found = body[field];
    if (typeof body.total_count === 'number') expected = body.total_count;
    items.push(...found);
    if (found.length === 0) return { items, complete: expected === undefined || items.length >= expected };
    if (found.length < 100 && (expected === undefined || items.length >= expected)) return { items, complete: true };
  }
  return { items, complete: false };
}

/** `api(method, path)` calls the REST API of this repository and returns the parsed body of a read. */
export async function rerunUnassigned(api, now) {
  const since = encodeURIComponent('>=' + new Date(now - DAY).toISOString());
  const { items: runs } = await allPages(
    api,
    page => `/actions/workflows/ci.yml/runs?per_page=100&page=${page}&created=${since}`,
    'workflow_runs',
    MAX_RUN_PAGES
  );
  const rerun = [];
  for (const run of newestPerBranch(runs)) {
    // A run that a person or a newer push stopped ends as `cancelled`, not as `failure`.
    if (run.status !== 'completed' || run.conclusion !== 'failure' || run.run_attempt >= MAX_ATTEMPTS) continue;
    const { items: jobs, complete } = await allPages(
      api,
      page => `/actions/runs/${run.id}/jobs?per_page=100&page=${page}`,
      'jobs',
      MAX_JOB_PAGES
    );
    if (!complete) continue;
    const unfinished = jobs.filter(job => !PASSED.includes(job.conclusion));
    if (!unfinished.length || !unfinished.every(neverStarted)) continue;
    await api('POST', `/actions/runs/${run.id}/rerun-failed-jobs`);
    rerun.push(run.id);
  }
  return rerun;
}

if (import.meta.main) {
  const { GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN } = process.env;
  assert.ok(GITHUB_API_URL && GITHUB_REPOSITORY && GITHUB_TOKEN, 'Expected the GitHub Actions environment and a token');
  const rerun = await rerunUnassigned(async (method, path) => {
    const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}${path}`, {
      method,
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${GITHUB_TOKEN}`, 'X-GitHub-Api-Version': '2022-11-28' },
      signal: AbortSignal.timeout(30_000),
    });
    assert.ok(response.ok, `${method} ${path}: HTTP ${response.status}`);
    return method === 'GET' ? response.json() : undefined;
  }, Date.now());
  console.log(`Reran ${rerun.length} CI runs: ${rerun.join(', ') || 'none'}`);
}
