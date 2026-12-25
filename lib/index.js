// Entry for Node, browsers, Bun and Deno. The module is compiled from bytes
// embedded in JavaScript, so there is no file to fetch or to configure.
import { provide } from './zlibwasm.js';
import bytes from './inflate-bytes.js';

// As they are now: tests of other people replace timers by ones that stand still, and the streams would stand still with them.
const { setImmediate, setTimeout, MessageChannel } = /** @type {any} */ (globalThis);

/** What the streams of a lane may do in one turn of the event loop: 2 MiB, or 2 ms. */
const SHARE = 2 ** 21;
/** First come, first served: whoever wants another step stands at the end again, and nobody is overtaken. */
const lane = () => ({
  left: SHARE,
  /** steps that wait for a turn, each of another stream, and how to ask for a turn in the name of that one @type {{ step(): void, ask(): void }[]} */
  waiting: [],
  free() { return this.left > 0; }, // and then nobody waits: `serve` leaves something only when nothing is left
  /** @param {() => void} step */
  wait(step) {
    if (!busy()) ask(); // or fails, and then nobody else shall wait for it
    // A turn keeps the AsyncLocalStorage of whoever asked for it, and what `then` calls has that of this stream. If `serve` asked by itself,
    // the first one's would go on for as long as anybody waits.
    /** @type {any} */ let mine;
    new Promise((resolve) => { mine = resolve; }).then(ask);
    this.waiting.push({ step, ask: mine });
  },
});
const lanes = [lane(), lane()], busy = () => lanes.some(({ waiting }) => waiting.length);
function serve() {
  lanes.forEach((lane) => {
    lane.left = SHARE;
    let n = 0;
    while (n < lane.waiting.length && lane.left > 0) lane.waiting[n++].step();
    lane.waiting.splice(0, n);
  });
  lanes.find(({ waiting }) => waiting.length)?.waiting[0].ask();
}

// Browsers have no setImmediate, and hold timers back, in a hidden page to one a second. So there the turn is a message to ourselves.
// But WebKit does not look at a worker's timers while there are messages, and a message to a page that goes into the back/forward cache
// can get lost. So there is always a timer on its way too, and whichever comes first is the turn. If the timer does not come within
// PATIENCE turns no more messages are sent until it does.
const PATIENCE = 16;
let timer = false, turns = 0;
/** where the message on its way will arrive @type {MessagePort | undefined} */
let port;

function ask() {
  if (setImmediate) return setImmediate(serve);
  if (!timer) { setTimeout(tick); timer = true; }
  if (!MessageChannel || (turns++ >= PATIENCE && !(/** @type {any} */ (globalThis).document?.hidden))) return;
  const { port1, port2 } = new MessageChannel();
  port = port1;
  port1.onmessage = arrived;
  port2.postMessage(0);
}
function arrived() {
  port?.close();
  port = undefined;
  serve();
}
function tick() {
  timer = false;
  turns = 0;
  arrived();
}

provide(() => new WebAssembly.Module(bytes()), lanes);

export { Inflater, InflateError, inflateSync, gunzipSync, inflateStream, gunzipStream, crc32, adler32, crc32Combine } from './zlibwasm.js';
