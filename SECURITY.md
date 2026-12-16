# Security

zlibwasm decodes untrusted input, so memory-safety, termination and resource-limit bugs are security bugs.

## What it guarantees (and what is tested)

- **No access outside its own memory.** The module has one linear memory of 3 pages (196,608 bytes), `min = max`, no `memory.grow`, and no imports. WebAssembly's sandbox confines every access to that memory; the test suite additionally runs a bounds sanitizer that checks every load and store against the region each function is allowed to touch.
- **Bounded work per call.** `step(budget)` does at most `budget` bytes of work and returns, whatever the input.
- **Bounded output.** `maxOutput` / `expectedSize` stop a stream before any byte beyond the limit is produced (decompression-bomb guard).
- **Same accept/reject decisions as zlib.** Differential fuzzing against zlib (Python's zlib-ng and Node's zlib), across chunkings down to 1-byte input and 1-byte budgets. See `docs/REPORT.md` and `run-all.sh`.

## Reporting a vulnerability

Please report privately to the maintainer rather than in a public issue, with a reproducing input if you have one. You will get an acknowledgement, and a fix or an explanation, as soon as practical.
