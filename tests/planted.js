// Bugs of the kind that tests/orders.js is there to find: checks that are
// missing, steps in the wrong order, promises that nobody settles. Each is
// [what is wrong, text in lib/zlibwasm.js, what stands there instead], perhaps
// with more pairs of texts. A stream that is over has forgotten its inflater, so
// a missing look at `running` does harm only where that is missing as well.
const FORGET = 'inflater = decoder = /** @type {any} */ (undefined);';
export const PLANTED = [
  // the handoff
  ['the stream is over only when the reader has heard of it', 'part.slice()), succeed)', 'part.slice()), () => {})'],
  ['the stream is over only after the first call of onTrailing', '      over();\n', '', '(error) => last?.reject(error));', '(error) => last?.reject(error)); over();'],
  ['onTrailing gets the chunk of the writer, not a copy', 'diverted(chunk.slice())', 'diverted(chunk)'],
  ['`give` wakes nobody', 'length: chunk.length });\n      wake();', 'length: chunk.length });'],
  ['`end` wakes nobody', 'end() { ended = true; wake(); }', 'end() { ended = true; }'],
  ['`end` is forgotten unless somebody waits', 'end() { ended = true; wake(); }', 'end() { wake(); }'],
  ['`take` waits after the end', 'if (!offered && !ended) await', 'if (!offered) await'],
  ['`take` does not see what is there already', 'if (!offered && !ended) await', 'if (!ended) await'],
  ['a write settles when its chunk is taken', 'return whole(taken)?.chunk;', 'taken?.resolve(); return whole(taken)?.chunk;'],
  ['a write settles although its buffer was detached', 'whole(taken)?.resolve();', 'taken?.resolve();'],
  ['later chunks do not go to onTrailing', 'diverted = sink;', ''],
  ['onTrailing is called again before it is done', 'await sink(part)', 'sink(part)'],
  ['the last write does not wait for onTrailing', '.then(() => last?.resolve(), (error) => last?.reject(error));', '.catch(() => {}); last?.resolve();'],
  ['the last write does not hear of the error of onTrailing', '(error) => last?.reject(error)', '() => last?.resolve()'],
  ['the last write never settles when onTrailing fails', '(error) => last?.reject(error)', '() => {}'],
  ['a chunk in work does not hear of an error', 'taken?.reject(error); offered?.reject(error);', 'offered?.reject(error);'],
  ['a chunk that waits does not hear of an error', 'taken?.reject(error); offered?.reject(error);', 'taken?.reject(error);'],
  // the end
  ['the end may come twice', 'if (!running) return;\n    running = false;', 'running = false;'],
  ['the inflater is given back before the result is read from it', 'settle();\n    release(inflater);', 'release(inflater);\n    settle();'],
  ['the inflater is given back twice', 'release(inflater);\n    // or', 'release(inflater); release(inflater);\n    // or'],
  ['the inflater is kept', 'release(inflater);\n    // or', '// or'],
  ['the inflater is given back a microtask late', 'release(inflater);\n    // or', 'const late = inflater; queueMicrotask(() => release(late));\n    // or'],
  ['the reader does not hear of an error', 'readableSide.error(error);', ''],
  ['the writer does not hear of an error', 'writableSide.error(error);', ''],
  ['a write in progress does not hear of an error', 'input.fail(error);', ''],
  ['`result` does not hear of an error', 'result.reject(error);', ''],
  ['`result` ends well after an error', 'result.reject(error);', 'result.resolve({ consumed: 0, produced: 0 });'],
  ['the reader does not hear of the end', 'readableSide.close();', ''],
  ['`result` does not hear of the end', 'result.resolve({ consumed: decoder.consumed, produced: decoder.produced });', ''],
  // the decoder
  ['no look at `running` after a chunk', 'if (!running) return;\n      if (!chunk)', 'if (!chunk)', FORGET, ''],
  ['no look at `running` after a turn of the event loop', 'later(() => resolve(undefined)));\n        if (!running) return;', 'later(() => resolve(undefined)));', FORGET, ''],
  ['the look at `running` comes after the inflater is used', 'if (!running) return;\n      if (!chunk) return decoder.end();\n      const n = inflater.push(chunk);', 'if (!chunk) return decoder.end();\n      const n = inflater.push(chunk);\n      if (!running) return;', FORGET, ''],
  ['an error overtakes the output before it', 'if (inflater.output.length) yield inflater.output.slice(); // also what came before an error\n      if (error) throw error;', 'if (error) throw error;\n      if (inflater.output.length) yield inflater.output.slice();'],
  ['output is a view of the memory', 'yield inflater.output.slice();', 'yield inflater.output;'],
  ['the end of the input is no error', 'if (!chunk) return decoder.end();', 'if (!chunk) return;'],
  ['what follows is taken in the wrong order', '[inflater.unread, /** @type {Uint8Array} */ (chunk)]', '[/** @type {Uint8Array} */ (chunk), inflater.unread]'],
  ['what follows inside the inflater is lost', '[inflater.unread, /** @type {Uint8Array} */ (chunk)]', '[/** @type {Uint8Array} */ (chunk)]'],
  ['without onTrailing the stream ends before its input', 'while ((chunk = await input.take())) if (chunk.length) throw new InflateError(\'TRAILING_DATA\');', ''],
  ['only the next chunk after the end is looked at', 'while ((chunk = await input.take())) if', 'if ((chunk = await input.take())) if'],
  // the two sides
  ['an error of the decoder goes nowhere', 'catch (error) { fail(error); }\n      },', 'catch { /* */ }\n      },'],
  ['output is made before anybody asks', '{ highWaterMark: 0 }', '{ highWaterMark: 1 }'],
  ['`cancel` is ignored', "cancel: (reason) => fail(reason ?? new DOMException('The readable side was cancelled', 'AbortError')),", ''],
  ['`cancel` ends the stream well', "cancel: (reason) => fail(reason ?? new DOMException('The readable side was cancelled', 'AbortError')),", 'cancel: succeed,'],
  ['`abort` waits for the write in progress', "controller.signal?.addEventListener('abort', () => queueMicrotask(() => aborted(controller.signal.reason)));", ''],
  ['`abort` is ignored when no write is in progress', "controller.signal?.addEventListener('abort', () => queueMicrotask(() => aborted(controller.signal.reason)));", "controller.signal?.addEventListener('abort', () => queueMicrotask(() => { if (inflater?.consumed) aborted(controller.signal.reason); }));"],
  ['a chunk of the wrong kind fails only its write', 'catch (error) { fail(error); throw error; }', 'catch (error) { throw error; }'],
  ['`close` does not wait for the end', 'input.end(); await result.promise;', 'input.end();'],
  ['`close` does not end the input', 'input.end(); await result.promise;', 'await result.promise;'],
  // the inflaters
  ['two streams get the same inflater', 'idle.pop() ?? new Inflater()', 'idle.at(-1) ?? new Inflater()'],
];
