// Opens tests/browser.html in WebKit, the engine of Safari, and says what came of it.
//   xvfb-run node tests/webkit.js [--browser=/path/to/MiniBrowser]
// It wants WebKitGTK's driver (on Debian and Ubuntu: webkit2gtk-driver), and says so and does nothing without it.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url))), pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const binary = process.argv.find((a) => a.startsWith('--browser='))?.slice(10) ?? fs.globSync('/usr/{lib,libexec,lib64}/{*/,}webkit2gtk-4.*/MiniBrowser')[0];
if (!binary || !process.env.PATH.split(':').some((dir) => fs.existsSync(path.join(dir, 'WebKitWebDriver')))) {
  console.log('skipped: there is no WebKitWebDriver, or no MiniBrowser');
  process.exit();
}

const server = http.createServer(({ url }, response) => {
  const file = path.join(root, path.normalize(new URL(url, 'http://x').pathname));
  if (!/\.(js|html)$/.test(file) || !fs.existsSync(file)) return response.writeHead(404).end();
  return response.writeHead(200, { 'content-type': file.endsWith('.js') ? 'text/javascript' : 'text/html' }).end(fs.readFileSync(file));
});
await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });

const port = 20000 + process.pid % 20000;
// Its sandbox does not start for root, as in a container. Nothing but the test page is opened.
const driver = spawn('WebKitWebDriver', [`--port=${port}`], { stdio: 'ignore', env: { ...process.env, ...(process.getuid?.() === 0 && { WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS: '1' }) } });
const ask = async (method, what, body = {}) => {
  const { value } = await (await fetch(`http://127.0.0.1:${port}/session${what}`, { method, ...(method === 'POST' && { body: JSON.stringify(body) }) })).json();
  if (value?.error) throw new Error(`${value.error}: ${value.message}`);
  return value;
};
let session;
try {
  for (let tries = 0; !session; tries++) try { session = await ask('POST', '', { capabilities: { alwaysMatch: { 'webkitgtk:browserOptions': { binary, args: ['--automation'] } } } }); } catch (error) { if (tries === 20) throw error; await pause(250); }
  const page = `/${session.sessionId}`;
  await ask('POST', `${page}/url`, { url: `http://127.0.0.1:${server.address().port}/tests/browser.html` });
  let text;
  for (const end = Date.now() + 600000; !(text = await ask('POST', `${page}/execute/sync`, { script: 'return document.getElementById("copy").disabled ? null : report()', args: [] }));) { if (Date.now() > end) throw new Error('nothing after ten minutes'); await pause(500); }
  console.log(text);
  if (/^FAIL/m.test(text)) process.exitCode = 1;
} finally {
  if (session) await ask('DELETE', `/${session.sessionId}`).catch(() => {});
  driver.kill();
  server.close();
}
