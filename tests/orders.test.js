// A slice of all the orders in which a stream can be used: tests/orders.js tries
// the rest of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QUICK, family } from './orders.js';

// in parts, because Bun gives a test five seconds
for (const [what, some, least] of /** @type {const} */ ([['two events', QUICK.slice(0, 1), 3000], ['bursts, small and large steps, two streams', QUICK.slice(1), 2000]])) test(`in whatever order things happen, what comes of a stream is as if they had happened one by one: ${what}`, async () => {
  let orders = 0;
  for (const worlds of some) orders += (await family(worlds)).orders;
  assert(orders > least, `only ${orders} orders`);
});
