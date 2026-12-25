// Entry for Cloudflare Workers, which may not compile WebAssembly at run time:
// the bundler ships the .wasm file and the import is a WebAssembly.Module.
import { provide } from './zlibwasm.js';
import module from './inflate.wasm';

// Not with a timer if it can be helped: from compatibility date 2026-08-04 the shortest takes 2 ms, longer than the share.
const { scheduler } = /** @type {any} */ (globalThis);
/** What the streams may do in one turn, in steps and in bytes. The clock stands still here, so a step of hostile input counts as any other. */
const STEPS = 16, SHARE = STEPS * 65536;
/**
 * Each stream waits for itself. It must not wait for what another request has asked for, which may be gone before it comes. But then all
 * that wait at the same time go on in the same turn, and have to share it. They are as many as have had theirs while this one waited,
 * or as many as have asked since: of those that begin at the same time, the first would otherwise think that it is alone. One whose turn
 * comes late, as in a Durable Object that is busy with its storage, has seen the others come many times. So nobody believes in many more
 * than the one before did.
 */
const lane = () => {
  let turns = 0, asked = 0, crowd = 0, spread = 0;
  return {
    left: SHARE,
    free() { return this.left > 0; },
    /** @param {() => void} step */
    wait(step) {
      // Where a Worker starts it refuses, and nobody else waits there.
      const before = turns, mine = asked++, ask = () => { if (scheduler?.wait) scheduler.wait(0).then(go, go); else setTimeout(go); };
      let sharing = 0, more = 0;
      const go = () => {
        turns++;
        if (!sharing) {
          sharing = crowd = Math.min(Math.max(turns - before, asked - mine), crowd + STEPS);
          // Nobody can do less than a step. So if a share is less than one, some go on now and the others some turns later. The golden ratio
          // spreads them evenly, whatever their number, and with a remainder of `turns` it would always be the same ones that come late.
          spread = (spread + 0.618034) % 1;
          more = Math.floor(spread * Math.ceil(sharing / STEPS));
        }
        if (more--) return ask();
        this.left = SHARE / sharing;
        step();
      };
      ask();
    },
  };
};

provide(() => module, [lane(), lane()]);

export { Inflater, InflateError, inflateSync, gunzipSync, inflateStream, gunzipStream, crc32, adler32, crc32Combine } from './zlibwasm.js';
