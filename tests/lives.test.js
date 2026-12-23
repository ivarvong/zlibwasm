// Random lives of streams, a sample: tests/fuzz-streams.js runs them for as
// long as you like.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lives } from './lives.js';

test('whatever writers and readers do, in any order, a stream keeps its promises', async () => {
  const count = {};
  for (let group = 1; group <= 6; group++) await lives(group, 1 + (group * 5) % 9, count);
  for (const end of ['done', 'given up', 'TRUNCATED', 'CORRUPT', 'OUTPUT_LIMIT', 'TRAILING_DATA']) assert(count[end] > 0, `none of them ended with ${end}`);
});
