// A slice of all the orders in which a stream can be used: tests/orders.js tries
// the rest of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QUICK, family } from './orders.js';

test('in whatever order things happen, what comes of a stream is as if they had happened one by one', async () => {
  let orders = 0;
  for (const some of QUICK) orders += (await family(some)).orders;
  assert(orders > 3000, `only ${orders} orders`);
});
