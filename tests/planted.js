// Bugs of the kind that tests/orders.js is there to find: checks that are
// missing, steps in the wrong order, promises that nobody settles. Each is
// [what is wrong, text in lib/zlibwasm.js, what stands there instead], perhaps
// with more pairs of texts. A stream that is over has forgotten its inflater, so
// a missing look at `running` does harm only where that is missing as well.
const ABORT = "controller.signal?.addEventListener('abort', () => queueMicrotask(() => aborted(controller.signal.reason)));";
const CANCEL = "cancel: (reason = new DOMException('The readable side was cancelled', 'AbortError')) => fail(reason),";
const TURN = 'await new Promise((resolve) => later(() => resolve(undefined)));\n          continue;';
const WAIT = 'if (!ended) { await new Promise((resolve) => { wake = () => resolve(undefined); }); continue; }';
const FORGET = 'inflater = decoder = /** @type {any} */ (undefined);';
export const PLANTED = [
  // the end
  ['the end may come twice', 'if (!running) return;\n    running = false;', 'running = false;'],
  ['the inflater is given back before the result is read from it', 'settle();\n    release(inflater);', 'release(inflater);\n    settle();'],
  ['the inflater is given back twice', 'release(inflater);\n    // or', 'release(inflater); release(inflater);\n    // or'],
  ['the inflater is kept', 'release(inflater);\n    // or', '// or'],
  ['the inflater is given back a microtask late', 'release(inflater);\n    // or', 'const late = inflater; queueMicrotask(() => release(late));\n    // or'],
  ['the reader does not hear of an error', 'readableSide.error(error);', ''],
  ['the writer does not hear of an error', 'writableSide.error(error);', ''],
  ['a write in progress does not hear of an error', 'writing?.reject(error);', ''],
  ['`result` does not hear of an error', 'result.reject(error);', ''],
  ['`result` ends well after an error', 'result.reject(error);', 'result.resolve({ consumed: 0, produced: 0 });'],
  ['the reader does not hear of the end', 'readableSide.close();', ''],
  ['`result` does not hear of the end', 'result.resolve({ consumed: decoder.consumed, produced: decoder.produced });', ''],
  // the write in progress
  ['a write settles although its buffer was detached', "if (writing && writing.all.length !== writing.length) throw new TypeError('the ArrayBuffer of a chunk was detached or resized before its write had settled');", ''],
  ['a write never settles', 'writing?.resolve(rest);', ''],
  ['a write that has settled is not forgotten', 'writing?.resolve(rest);\n    writing = undefined;', 'writing?.resolve(rest);'],
  ['a write settles as soon as it is made', 'wake();\n            rest', 'wake(); writing.resolve(undefined);\n            rest'],
  ['a write wakes nobody', 'chunk = all;\n            wake();', 'chunk = all;'],
  ['a write wakes before there is a chunk', 'chunk = all;\n            wake();\n            rest = await writing.promise;', 'wake(); await null;\n            chunk = all;\n            rest = await writing.promise;'],
  ['`close` wakes nobody', 'ended = true; wake();', 'ended = true;'],
  ['`close` is forgotten unless somebody waits', 'ended = true; wake();', 'wake();'],
  ['`close` does not wait for the end', 'wake(); await result.promise;', 'wake();'],
  ['`close` waits for ever when all is over', 'wake(); await result.promise;', 'wake(); await (running ? result.promise : new Promise(() => {}));'],
  ['a chunk of the wrong kind fails only its write', 'catch (error) { fail(error); throw error; }', 'catch (error) { throw error; }'],
  ['a chunk of the wrong kind passes', 'catch (error) { fail(error); throw error; }', 'catch (error) { fail(error); return; }'],
  ['a write after the end goes nowhere', 'else rest = all.slice();', ''],
  ['a write after the end goes to the decoder', 'if (running) {', 'if (all) {'],
  ['a write after the end is not copied', 'rest = all.slice()', 'rest = all'],
  // onTrailing
  ['the writer does not wait for onTrailing', 'await onTrailing?.(rest)', 'onTrailing?.(rest)'],
  ['an error of onTrailing goes nowhere', 'await onTrailing?.(rest);', 'try { await onTrailing?.(rest); } catch { /* */ }'],
  ['what follows inside the inflater is lost', 'rest.set(unread);', ''],
  ['what follows outside the inflater is lost', 'rest.set(chunk, unread.length);', ''],
  ['what follows is taken in the wrong order', 'rest.set(unread);\n            rest.set(chunk, unread.length);', 'rest.set(chunk);\n            rest.set(unread, chunk.length);'],
  ['the write that ends the stream settles without what follows', 'written(rest);', 'written();'],
  ['the end comes a microtask after what follows it', 'written(rest);', 'written(rest); await null;'],
  // the loop
  ['no look at `running` after a wait for input', WAIT, WAIT.replace('continue; }', 'state = decoder.step(); continue; }'), FORGET, ''],
  ['no look at `running` at all', 'while (running) {', 'for (;;) {', FORGET, ''],
  ['no look at `running` after a turn of the event loop', TURN, TURN.replace('continue;', 'state = decoder.step();'), FORGET, ''],
  ['a chunk that came during the turn is waited for', 'if (!chunk.length) {', 'if (!chunk.length || work === 0) {'],
  ['the end of the input is no error', "if (state !== 'done') decoder.end();", ''],
  ['the end of the input is always an error', "if (state !== 'done') decoder.end();", 'decoder.end();'],
  ['without onTrailing the stream ends before its input', "if (unread.length || chunk.length) throw new InflateError('TRAILING_DATA');", "if (unread.length || chunk.length) throw new InflateError('TRAILING_DATA'); return succeed();"],
  ['what follows inside the inflater is no error', 'if (unread.length || chunk.length) throw', 'if (chunk.length) throw'],
  ['an error overtakes the output before it', 'if (!(error instanceof InflateError && inflater.output.length)) throw error;', 'throw error;'],
  ['an error that comes with output waits for more input', "throw error; state = 'more'; }", 'throw error; }'],
  ['output is a view of the memory', 'enqueue(inflater.output.slice())', 'enqueue(inflater.output)'],
  ['an error of the decoder goes nowhere', 'catch (error) { fail(error); }\n  }', 'catch { /* */ }\n  }'],
  // the two sides
  ['output is made before anybody asks', '{ highWaterMark: 0 }', '{ highWaterMark: 1 }'],
  ['`cancel` is ignored', CANCEL, ''],
  ['`cancel` ends the stream well', CANCEL, 'cancel: succeed,'],
  ['`abort` waits for the write in progress', ABORT, ''],
  // the inflaters
  ['two streams get the same inflater', 'idle.pop() ?? new Inflater()', 'idle.at(-1) ?? new Inflater()'],
];
