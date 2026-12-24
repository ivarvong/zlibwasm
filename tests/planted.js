// Bugs of the kind that tests/orders.js is there to find: checks that are
// missing, steps in the wrong order, promises that nobody settles. Each is
// [what is wrong, text in lib/zlibwasm.js, what stands there instead], perhaps
// with more pairs of texts. A stream that is over has forgotten its inflater, so
// a missing look at `running` does harm only where that is missing as well.
const ABORT = "controller.signal?.addEventListener('abort', () => queueMicrotask(() => aborted(controller.signal.reason)));";
const CANCEL = "cancel: (reason = new DOMException('The readable side was cancelled', 'AbortError')) => fail(reason),";
const LATER = 'resolve(running && step())';
const WAIT = 'if (!ended) { await new Promise((resolve) => { wake = () => resolve(undefined); }); continue; }';
const FORGET = 'inflater = /** @type {any} */ (undefined);\n  };\n  /** @type {unknown} */', KEEP = '};\n  /** @type {unknown} */', DECODER = 'decoder = /** @type {any} */ (undefined); // it';
export const PLANTED = [
  // the end, which could come twice now without harm: whatever it settles has settled, and `giveBack` looks for itself
  ['the inflater is given back twice', 'if (inflater) release(inflater);', 'if (inflater) { release(inflater); release(inflater); }'],
  ['the inflater is kept', 'if (inflater) release(inflater);', ''],
  ['the inflater is given back a microtask late', 'if (inflater) release(inflater);', 'const late = inflater; if (late) queueMicrotask(() => release(late));'],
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
  ['a chunk of the wrong kind fails only its write', 'writing = undefined; fail(error); throw error; }', 'writing = undefined; throw error; }'],
  ['a chunk of the wrong kind passes', 'writing = undefined; fail(error); throw error; }', 'writing = undefined; fail(error); return; }'],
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
  ['no look at `running` after a wait for input', WAIT, WAIT.replace('continue; }', 'state = decoder.step(); continue; }'), FORGET, KEEP, DECODER, '// it'],
  ['no look at `running` at all', 'while (running) {', 'for (;;) {', FORGET, KEEP, DECODER, '// it'],
  ['no look at `running` after a turn of the event loop', LATER, 'resolve(step())', FORGET, KEEP, DECODER, '// it'],
  ['nobody hears that a step which had to wait has failed', 'catch (error) { reject(error); } });', 'catch { /* */ } });'],
  ['a step does not say that it has made output', 'return length > 0;', 'return false;'],
  ['a step says that it has made output when it has not', 'return length > 0;', 'return true;'],
  ['the end of the input is no error', "if (state === 'input') decoder.end();", ''],
  ['the end of the input is always an error', "if (state === 'input') decoder.end();", 'decoder.end();'],
  ['without onTrailing the stream ends before its input', "if (unread.length || chunk.length) throw new InflateError('TRAILING_DATA');", "if (unread.length || chunk.length) throw new InflateError('TRAILING_DATA'); return succeed();"],
  ['what follows inside the inflater is no error', 'if (unread.length || chunk.length) throw', 'if (chunk.length) throw'],
  ['an error overtakes the output before it', 'if (!(error instanceof InflateError && inflater.output.length)) throw error;', 'throw error;'],
  ['an error that comes with output waits for more input', "throw error; state = 'more'; }", 'throw error; }'],
  ['output is a view of the memory', 'enqueue(output.slice())', 'enqueue(output)'],
  ['an error of the decoder goes nowhere', 'catch (error) { fail(error); }\n  }', 'catch { /* */ }\n  }'],
  // the two sides
  ['output is made before anybody asks', '{ highWaterMark: 0 }', '{ highWaterMark: 1 }'],
  ['`cancel` is ignored', CANCEL, ''],
  ['`cancel` ends the stream well', CANCEL, 'cancel: succeed,'],
  ['`abort` waits for the write in progress', ABORT, ''],
  // the inflaters
  ['input that comes later gets a new inflater', 'if (!inflater) begin();', 'begin();'],
  ['the inflater is given back although it holds what follows', 'decoder.over && !inflater.unread.length', 'decoder.over'],
  ['the next member gets another decoder', 'if (decoder) decoder.inflater = inflater; else decoder', 'decoder'],
  ['the decoder goes on with the inflater that it had', 'if (decoder) decoder.inflater = inflater; else decoder', 'if (!decoder) decoder'],
  ['an inflater is held before there is input', 'finally { giveBack(); }', 'finally { if (refused) giveBack(); }'],
  ['two streams get the same inflater', 'idle.pop() ?? new Inflater()', 'idle.at(-1) ?? new Inflater()'],
];
