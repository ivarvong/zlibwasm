// Every way that a decision in lib/zlibwasm.js, lib/index.js and tools/wat.js can go is taken by the tests of
// those files, and each part of a condition decides for itself. corpus.test.js says the same of the module.
// `node tests/branches.js` prints what is taken, by whom and how often.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import module from 'node:module';
import { alone, cases, decisions } from './javascript.js';
import { measure, wrong } from './branches.js';
import { mutants } from './mutate.js';

/** These take long, and no way that the others do not take. */
const SLOW = 'makes output only|stops at 32 MiB|reads a whole file, as|many small members|timers fire|keeps no inflater|to a worker|not after each step|does not hold up the event loop|half way does not disturb|stay apart|two inflaters do not|bounds the blocks|entries for two literals|platform makes of';
/** Taken by work.test.js and package.test.js, in the entry for Workers. */
const ELSEWHERE = /^lib\/workerd|js : \(fn\) =>: function called|sharing = 1: default given/;

test('the tests take every way in the JavaScript', { skip: (!module.registerHooks || 'Bun' in globalThis) && 'needs Node 22.15 or later' }, async () => {
  const { rows, failed } = await measure(['wat', 'streams', 'buffers', 'callers', 'steps', 'errors', 'leftovers'], { wat: false, skip: SLOW });
  assert.deepEqual(failed, []);
  assert(rows.length > 1000);
  assert.deepEqual(wrong(rows).filter((what) => !ELSEWHERE.test(what)), []);
});

test('what counts as a decision, and when a part of one decides', () => {
  const found = decisions(`function f(a, b = 1) {
    for (const x of a) if (x > 1 && !(b || x?.y)) return x ?? b;
    return a.pop() || /a|b/.test(b) ? await g() : Math.min(a, b);
  }`);
  assert.deepEqual(found.map(({ id, kind, parts, ways }) => `${id} ${kind}${parts ? ` ${parts.length}` : ''} ${ways.join('/')}`), [
    '1:1 function called', '1:15 default used/given', '2:5 loop no round/rounds', '2:28 condition 3 yes/no', '2:45 optional nothing/something', '2:60 nullish nothing/something',
    '3:12 condition 2 yes/no', '3:39 await fulfilled/rejected', '3:51 least first/second']);
  const { answer } = found[3], [yes, no, not] = [true, false, undefined]; // x > 1 && !(b || x?.y)
  assert.deepEqual([[yes, no, no], [yes, no, yes], [yes, yes, not], [no, not, not]].map(answer), [yes, no, no, no]);
  assert.deepEqual([0, 1, 2].map((part) => alone(answer, [[[yes, no, no], 5], [[yes, no, yes], 2], [[no, not, not], 1]], part)), [{ yes: 5, no: 1 }, { yes: 0, no: 5 }, { yes: 2, no: 5 }]);
  assert.deepEqual(decisions('x = a && b || c;')[0].ways, [1, 2]); // which part the value comes from
  assert.deepEqual(cases('^(a|b)?[+-]c*$').map(([name]) => name), ['only a', 'only b', 'without (a|b)', 'with (a|b)', '+ for [+-]', '- for [+-]', 'without c', 'with c']);
});

test('tests/mutate.js can read every file that it changes', () => {
  for (const [target, least] of Object.entries({ wat: 3000, js: 1000, entry: 50, workerd: 20, asm: 500 })) assert(mutants(target).length > least, target);
});
