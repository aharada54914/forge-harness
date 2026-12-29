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

test('jobs pagination stops after page 1 when total_count equals the first page length', async () => {
  const page1 = [...Array.from({length: 99}, () => passed), unassigned]
  const {result, calls} = await runWithPagedJobs([page1, [failed]], 100)
  assert.deepEqual(result, [42])
  assert.equal(calls.filter(path => path.includes('/jobs?')).length, 1)
})

test('jobs pagination follows total_count even when page 1 returns fewer than 100 items', async () => {
  const page1 = [...Array.from({length: 49}, () => passed), unassigned]
  const page2 = [failed]
  const {result, calls} = await runWithPagedJobs([page1, page2], 51)
  assert.deepEqual(result, [])
  assert.equal(calls.filter(path => path.includes('/jobs?')).length, 2)
})
