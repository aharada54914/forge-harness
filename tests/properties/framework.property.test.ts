import assert from 'node:assert/strict';
import test from 'node:test';
import {
  array, ascii, bool, checkProperty, elements, int, json, jsonEqual, mulberry32, oneOf, permutation, property, PropertyFailure,
  record, string, subarray, tuple, unicode, type Arbitrary,
} from './shrinking-pbt.ts';

function falsify<T>(name: string, arb: Arbitrary<T>, predicate: (v: T) => unknown): PropertyFailure {
  try {
    checkProperty(name, arb, predicate, { runs: 300 });
  } catch (error) {
    assert.ok(error instanceof PropertyFailure, String(error));
    assert.match(error.message, /seed \d+; reproduce with FORGE_PBT_SEED=\d+/);
    assert.match(error.message, /Shrunk counterexample/);
    return error;
  }
  assert.fail('expected the property to be falsified: ' + name);
}

test('the PRNG stream is deterministic per seed and uniform within inclusive bounds', t => {
  property(t, tuple(int(0, 0xffffffff), int(-50, 50), int(0, 100)), ([seed, lo, span]) => {
    const a = mulberry32(seed), b = mulberry32(seed);
    for (let i = 0; i < 20; i++) {
      const x = a.int(lo, lo + span);
      assert.equal(x, b.int(lo, lo + span));
      assert.ok(x >= lo && x <= lo + span);
    }
  }, { runs: 300 });
});

test('integer counterexamples shrink to the exact boundary', () => {
  assert.equal(falsify('int boundary', int(0, 100000), n => n < 1234).shrunk, 1234);
  assert.equal(falsify('negative boundary', int(-100000, 100000), n => n > -777).shrunk, -777);
});

test('arrays shrink by deleting elements and shrinking the survivors', () => {
  assert.deepEqual(falsify('array element', array(int(0, 1000), { maxLength: 40 }), xs => xs.every(x => x < 500)).shrunk, [500]);
  const sum = falsify('array sum', array(int(0, 100), { maxLength: 40 }), xs => xs.reduce((a, b) => a + b, 0) <= 150);
  assert.equal((sum.shrunk as number[]).reduce((a, b) => a + b, 0), 151);
});

test('strings, records and tuples shrink structurally', () => {
  assert.equal(falsify('string marker', ascii({ maxLength: 40 }), s => !s.includes('z')).shrunk, 'z');
  const rec = falsify('record field', record({ a: int(0, 100), b: bool(), c: string() }), r => !(r.a > 10 && r.b));
  assert.deepEqual(rec.shrunk, { a: 11, b: true, c: '' });
});

test('oneOf shrinks towards the earliest failing alternative', () => {
  assert.equal(falsify('oneOf', oneOf(int(0, 10), int(100, 200)), n => n < 150).shrunk, 150);
});

test('permutations are bijections, subarrays preserve order, and both shrink towards identity', t => {
  property(t, array(int(0, 1000), { maxLength: 15 }).chain(xs => tuple(permutation(xs), subarray(xs)).map(([p, s]) => ({ xs, p, s }))),
    ({ xs, p, s }) => {
      assert.deepEqual([...p].sort((a, b) => a - b), [...xs].sort((a, b) => a - b));
      let i = 0;
      for (const v of s) {
        while (i < xs.length && xs[i] !== v) i++;
        assert.ok(i < xs.length, 'subarray element out of order');
        i++;
      }
    }, { runs: 300 });
  const identity = falsify('permutation shrink', permutation([0, 1, 2, 3, 4, 5, 6, 7]), p => p[0] === 0);
  assert.equal((identity.shrunk as number[]).filter((v, i) => v !== i).length, 2, 'shrinks to a single transposition');
  assert.deepEqual(falsify('subarray shrink', subarray([1, 2, 3, 4, 5, 6]), s => !s.includes(4)).shrunk, [4]);
});

test('generated JSON values survive a JSON round trip and unicode strings stay well formed', t => {
  property(t, tuple(json(), unicode({ maxLength: 40 })), ([value, text]) => {
    assert.ok(jsonEqual(JSON.parse(JSON.stringify(value)), value));
    assert.ok(text.isWellFormed());
  }, { runs: 400 });
  property(t, elements('a', 'b'), v => ['a', 'b'].includes(v), { runs: 20 });
});
