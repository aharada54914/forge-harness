import test from 'node:test'
import assert from 'node:assert/strict'
import {rerunUnassigned} from '../.github/workflows/scripts/rerun-unassigned.mjs'

const NOW = Date.parse('2026-12-25T09:00:00Z')
const run = {
  id: 42,
  run_number: 1,
  run_attempt: 1,
  event: 'pull_request',
  head_branch: 'topic',
  head_repository: {id: 7},
  status: 'completed',
  conclusion: 'failure'
}
const passed = {conclusion: 'success', runner_id: 5, steps: [{conclusion: 'success'}]}
const unassigned = {conclusion: 'cancelled', runner_id: 0, steps: []}
const failed = {conclusion: 'failure', runner_id: 6, steps: [{conclusion: 'failure'}]}

async function runWithPagedJobs(pages, totalCount) {
  const calls = []
  const posted = []
  const result = await rerunUnassigned(async (method, path) => {
    if (method === 'POST') {
      posted.push(path)
      return {}
    }
    calls.push(path)
    if (path.startsWith('/actions/workflows/ci.yml/runs?'))
      return {total_count: 1, workflow_runs: [run]}
    const query = new URL(path, 'https://api.example').searchParams
    const page = Number(query.get('page'))
    assert.ok(Number.isInteger(page) && page >= 1, 'jobs endpoint must pass positive page parameter')
    const found = pages[page - 1] ?? []
    return totalCount === undefined ? {jobs: found} : {total_count: totalCount, jobs: found}
  }, NOW)
  assert.deepEqual(posted, result.map(id => `/actions/runs/${id}/rerun-failed-jobs`))
  return {result, calls}
}

test('a failed job on page 2 prevents rerunning even when page 1 has only passed or unassigned jobs', async () => {
  const page1 = [...Array.from({length: 99}, () => passed), unassigned]
  const page2 = [failed]
  const {result, calls} = await runWithPagedJobs([page1, page2])
  assert.deepEqual(result, [])
  assert.equal(calls.filter(path => path.includes('/jobs?')).length, 2)
})

test('an unassigned job on page 2 triggers a rerun when page 1 jobs all passed', async () => {
  const page1 = Array.from({length: 100}, () => passed)
  const page2 = [unassigned]
  const {result, calls} = await runWithPagedJobs([page1, page2])
  assert.deepEqual(result, [42])
  assert.equal(calls.filter(path => path.includes('/jobs?')).length, 2)
})

test('under-reported total_count on a full page still reads page 2 and catches a failed job', async () => {
  const page1 = [...Array.from({length: 99}, () => passed), unassigned]
  const {result, calls} = await runWithPagedJobs([page1, [failed]], 100)
  assert.deepEqual(result, [])
  assert.equal(calls.filter(path => path.includes('/jobs?')).length, 2)
})

test('truncated job pagination (short total_count or page cap) refuses to rerun fail-safe', async () => {
  const truncated = await runWithPagedJobs([[unassigned], []], 2)
  assert.deepEqual(truncated.result, [])

  const cappedPages = Array.from({length: 51}, (_, idx) => [idx === 50 ? failed : unassigned])
  const capped = await runWithPagedJobs(cappedPages, 51)
  assert.deepEqual(capped.result, [])
  assert.equal(capped.calls.filter(path => path.includes('/jobs?')).length, 50)
})

test('jobs pagination follows total_count even when page 1 returns fewer than 100 items', async () => {
  const page1 = [...Array.from({length: 49}, () => passed), unassigned]
  const page2 = [failed]
  const {result, calls} = await runWithPagedJobs([page1, page2], 51)
  assert.deepEqual(result, [])
  assert.equal(calls.filter(path => path.includes('/jobs?')).length, 2)
})

test('workflow_runs pagination respects GitHub 10-page cap without requesting page 11', async () => {
  const runPagesRequested = []
  const result = await rerunUnassigned(async (method, path) => {
    if (method === 'POST') throw new Error('unexpected POST')
    const query = new URL(path, 'https://api.example').searchParams
    const page = Number(query.get('page'))
    runPagesRequested.push(page)
    assert.ok(page <= 10, 'must not request page > 10 for workflow_runs')
    return {
      total_count: 1500,
      workflow_runs: Array.from({length: 100}, (_, i) => ({
        ...run,
        id: page * 1000 + i,
        run_number: page * 1000 + i,
        head_branch: `b-${page}-${i}`,
        conclusion: 'success'
      }))
    }
  }, NOW)
  assert.deepEqual(result, [])
  assert.equal(runPagesRequested.length, 10)
})
