import assert from 'node:assert/strict';
import test from 'node:test';
import {models} from '../../formal/model-checker.ts';

// The release/acquire and predecessor regressions run in epoch(), masked paths in inputs(),
// and the SQL completion boundary in observations(). The 512-byte Antigravity regression
// uses generated Unicode inputs in tests/properties/hook-guard.property.test.ts.
for(const model of models) {
  test(model.name+' exhausts the graph and validates the implementation evidence',async t=>{
    const r=await model();
    assert.ok(r.states>0 && r.transitions>=r.states && r.checks>0);
    assert.equal(r.pending,0);
    assert.equal(r.deadlocks,0,JSON.stringify(r.violations));
    assert.deepEqual(r.violations,{});
    t.diagnostic(JSON.stringify({states:r.states,transitions:r.transitions,checks:r.checks,sha256:r.digest}));
  });
}
