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
  /** steps that wait for a turn, each of another stream @type {(() => void)[]} */
  waiting: [],
  free() { return !this.waiting.length && this.left > 0; },
  /** @param {() => void} step */
  wait(step) {
    if (!busy()) ask(); // or fails, and then nobody else shall wait for it
    this.waiting.push(step);
  },
});
const lanes = [lane(), lane()], busy = () => lanes.some(({ waiting }) => waiting.length);
function serve() {
  lanes.forEach((lane) => {
    lane.left = SHARE;
    let n = 0;
    while (n < lane.waiting.length && lane.left > 0) lane.waiting[n++]();
    lane.waiting.splice(0, n);
  });
  if (busy()) ask();
}

// Browsers have no setImmediate, and hold timers back, in a hidden page to one a second. So there the turn is a message to ourselves.
// But WebKit does not look at a worker's timers while there are messages, and a message to a page that goes into the back/forward cache
// can get lost. So there is always a timer on its way too. If it does not come within PATIENCE turns no more messages are sent until it
// does. And a message that two timers in a row have overtaken is not waited for any more.
const PATIENCE = 16;
let timer = false, turns = 0;
/** the one on its way @type {{ port1: MessagePort, late?: boolean } | undefined} */
let message;

function ask() {
  if (setImmediate) return setImmediate(serve);
  if (!timer) { setTimeout(tick); timer = true; }
  if (!MessageChannel || (turns++ >= PATIENCE && !(/** @type {any} */ (globalThis).document?.hidden))) return;
  const { port1, port2 } = new MessageChannel();
  message = { port1 };
  port1.onmessage = arrived;
  port2.postMessage(0);
}
function arrived() {
  message?.port1.close();
  message = undefined;
  serve();
}
function tick() {
  timer = false;
  turns = 0;
  if (!message || message.late) return arrived();
  message.late = true;
  setTimeout(tick);
  timer = true;
}

provide(() => new WebAssembly.Module(bytes()), lanes);

export { Inflater, InflateError, inflateSync, gunzipSync, inflateStream, gunzipStream, crc32, adler32, crc32Combine } from './zlibwasm.js';
