import assert from 'node:assert/strict';
import test from 'node:test';
import { totalCents } from '../src/order.ts';

test('charge for every unit in every line', () => {
  assert.equal(totalCents([{ unitPriceCents: 350, quantity: 2 }, { unitPriceCents: 45, quantity: 1 }]), 745);
});

test('reject nonpositive quantities', () => {
  assert.throws(() => totalCents([{ unitPriceCents: 350, quantity: 0 }]), RangeError);
});
