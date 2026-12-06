import assert from 'node:assert/strict';
import test from 'node:test';
import { totalCents } from '../src/order.ts';

test('charge for every unit in every line', () => {
  assert.equal(totalCents([{ unitPriceCents: 350, quantity: 2 }, { unitPriceCents: 45, quantity: 1 }]), 745);
});

test('reject nonpositive quantities', () => {
  assert.throws(() => totalCents([{ unitPriceCents: 350, quantity: 0 }]), RangeError);
});

test('accept an empty order, zero prices and a single item', () => {
  assert.equal(totalCents([]), 0);
  assert.equal(totalCents([{ unitPriceCents: 0, quantity: 8 }]), 0);
  assert.equal(totalCents([{ unitPriceCents: 11, quantity: 1 }]), 11);
});

test('reject invalid unit prices and quantities', () => {
  for (const value of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => totalCents([{ unitPriceCents: 10, quantity: value }]), RangeError);
    assert.throws(() => totalCents([{ unitPriceCents: value, quantity: 1 }]), RangeError);
  }
});

test('reject extended prices and sums outside safe integer cents', () => {
  const max = Number.MAX_SAFE_INTEGER;
  assert.throws(() => totalCents([{ unitPriceCents: max, quantity: 2 }]), RangeError);
  assert.throws(() => totalCents([{ unitPriceCents: max, quantity: 1 }, {unitPriceCents: 1, quantity: 1}]), RangeError);
});
