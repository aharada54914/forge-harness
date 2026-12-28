import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { parseYaml } from './yaml.ts';
import { rerunUnassigned } from './rerun-unassigned.mjs';

const NOW = Date.parse('2026-12-25T09:00:00Z');
const run = fields => ({ id: 1, run_number: 1, run_attempt: 1, event: 'pull_request', head_branch: 'topic', head_repository: { id: 7 },
  status: 'completed', conclusion: 'failure', ...fields });
const passed = { conclusion: 'success', runner_id: 5, steps: [{ conclusion: 'success' }] };
const unassigned = { conclusion: 'cancelled', runner_id: 0, steps: [] };
const failed = { conclusion: 'failure', runner_id: 6, steps: [{ conclusion: 'failure' }] };

async function reruns(runs, jobsById) {
  const posted = [];
  const result = await rerunUnassigned(async (method, path) => {
    if (method === 'POST') { posted.push(path); return {}; }
    if (path.startsWith('/actions/workflows/ci.yml/runs?')) {
      const query = new URL(path, 'https://api.example').searchParams;
      assert.equal(query.get('created'), '>=2026-12-24T09:00:00.000Z');
      const [page, size] = [Number(query.get('page')), Number(query.get('per_page'))];
      return { workflow_runs: runs.slice((page - 1) * size, page * size) };
    }
    return { jobs: jobsById[/^\/actions\/runs\/(\d+)\/jobs\?/.exec(path)[1]] };
  }, NOW);
  assert.deepEqual(posted, result.map(id => `/actions/runs/${id}/rerun-failed-jobs`));
  return result;
}

test('a run whose only unfinished job never got a runner is rerun', async () => {
  assert.deepEqual(await reruns([run()], { 1: [passed, unassigned] }), [1]);
});

test('a job that started is never rerun', async () => {
  for (const job of [failed, { ...failed, conclusion: 'timed_out' }, { ...passed, conclusion: 'cancelled' }, { ...unassigned, runner_id: 6 }]) {
    assert.deepEqual(await reruns([run()], { 1: [passed, job] }), []);
    assert.deepEqual(await reruns([run()], { 1: [passed, job, unassigned] }), []);
  }
});

test('a passed, stopped or unfinished run is left alone', async () => {
  for (const fields of [{ conclusion: 'success' }, { conclusion: 'cancelled' }, { status: 'in_progress', conclusion: null }]) {
    assert.deepEqual(await reruns([run(fields)], { 1: [passed, unassigned] }), []);
  }
  assert.deepEqual(await reruns([run()], { 1: [passed] }), []);
});

test('a run is rerun five times at most', async () => {
  assert.deepEqual(await reruns([run({ run_attempt: 5 })], { 1: [unassigned] }), [1]);
  assert.deepEqual(await reruns([run({ run_attempt: 6 })], { 1: [unassigned] }), []);
});

test('only the newest run of each branch is rerun', async () => {
  const jobs = { 1: [unassigned], 2: [unassigned], 3: [unassigned], 4: [unassigned] };
  const newer = run({ id: 2, run_number: 2, status: 'in_progress', conclusion: null });
  assert.deepEqual(await reruns([newer, run()], jobs), []);
  assert.deepEqual(await reruns([run(), newer], jobs), []);
  const others = [run(), run({ id: 3, event: 'push', head_branch: 'main' }), run({ id: 4, head_repository: { id: 8 } })];
  assert.deepEqual(await reruns(others, jobs), [1, 3, 4]);
});

test('a run on a later page is rerun', async () => {
  const busy = Array.from({ length: 100 }, (_, i) => run({ id: i + 2, run_number: i + 2, head_branch: 'busy', conclusion: 'success' }));
  assert.deepEqual(await reruns([...busy, run()], { 1: [unassigned] }), [1]);
});

test('the end of a CI run starts the check, by the name that ci.yml has', () => {
  const dir = new URL('../', import.meta.url);
  const workflows = new Map();
  for (const file of readdirSync(dir).filter(name => /\.ya?ml$/.test(name))) {
    const workflow = parseYaml(readFileSync(new URL(file, dir), 'utf8'));
    assert.ok(workflow.on && Object.keys(workflow.jobs).length, file);
    workflows.set(file, workflow);
  }
  const rerun = workflows.get('rerun-unassigned.yml'), ci = workflows.get('ci.yml');
  assert.deepEqual(rerun.on.workflow_run, { workflows: [ci.name], types: ['completed'] });
});
