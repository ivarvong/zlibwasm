#!/bin/sh
# zlibwasm: all correctness evidence with one command.
#   ./run-all.sh         full (~30 min on 2 CPUs)     ./run-all.sh quick   subset (~3 min)
# Logs: lib/logs/*.log; PASS/FAIL summary on stdout; exit status 0 only if everything passed.
cd "$(dirname "$0")" || exit 1
MODE=${1:-full}
mkdir -p logs; rm -f logs/*.log
node build.mjs > logs/build.log 2>&1 && node build-ts.mjs >> logs/build.log 2>&1 || { echo "FAIL build"; cat logs/build.log; exit 1; }
export CORPUS_DIR="${CORPUS_DIR:-$(pwd)/corpora}"
[ -d "$CORPUS_DIR/silesia-x" ] || sh scripts/fetch-corpora.sh "$CORPUS_DIR" > logs/fetch.log 2>&1 || { echo "FAIL fetch corpora"; cat logs/fetch.log; exit 1; }
[ -f "$CORPUS_DIR/synth.bin" ] || python3 test/gen_corpus.py "$CORPUS_DIR/synth.bin" src > logs/gen_corpus.log 2>&1
for f in inflate inflate.simd; do
  { npx wasm-objdump -x build/$f.wasm | grep "pages:"; echo "memory.grow count: $(npx wasm-objdump -d build/$f.wasm | grep -c memory.grow)"; echo "imports: $(npx wasm-objdump -x build/$f.wasm | grep -c '^Import')"; } > logs/static.$f.log 2>&1
  grep -q "initial=3 max=3" logs/static.$f.log && grep -q "memory.grow count: 0" logs/static.$f.log && grep -q "imports: 0" logs/static.$f.log \
    && echo "PASS static $f: memory initial=3 max=3 pages, 0 memory.grow instructions, 0 imports" >> logs/static.$f.log || echo "FAIL static $f" >> logs/static.$f.log
done
if [ "$MODE" = quick ]; then SAMPLE=40; FUZZ=60000; SEEDS="1"; SANFUZZ=8000; else SAMPLE=1; FUZZ=600000; SEEDS="11 12 13 14"; SANFUZZ=40000; fi
(
  KERNEL=inflate node test/api.mjs > logs/api.inflate.log 2>&1
  KERNEL=inflate.simd node test/api.mjs > logs/api.inflate.simd.log 2>&1
  node test/sanitize_corpus.mjs > logs/sanitize_corpus.log 2>&1
  SANITIZE=1 node test/fuzz.mjs --cases=$SANFUZZ --seed=5 --log=${TMPDIR:-/tmp}/fzsan.bin > logs/fuzz.sanitized.log 2>&1; rm -f ${TMPDIR:-/tmp}/fzsan.bin
  KERNEL=inflate.simd node test/inflate.mjs --sample=$SAMPLE > logs/synth.inflate.simd.log 2>&1
) &
(
  KERNEL=inflate node test/inflate.mjs --sample=$SAMPLE > logs/synth.inflate.log 2>&1
  for s in $SEEDS; do
    node test/fuzz.mjs --cases=$FUZZ --seed=$s --log=${TMPDIR:-/tmp}/fz$s.bin > logs/fuzz.$s.log 2>&1
    python3 test/fuzz_check.py ${TMPDIR:-/tmp}/fz$s.bin > logs/fuzz_python.$s.log 2>&1; rm -f ${TMPDIR:-/tmp}/fz$s.bin
  done
) &
wait
grep -h "^PASS\|^FAIL\|sanitizer:\|disagreements\|reject-kind differences (ref" logs/*.log | cut -c1-330
BAD=$(ls logs/static.*.log logs/api.*.log logs/synth.*.log logs/fuzz*.log logs/sanitize_corpus.log | while read f; do grep -q "^PASS" "$f" && ! grep -q "^FAIL" "$f" || echo "$f"; done)
[ -z "$BAD" ] && echo "LIB ALL PASS" || { echo "LIB FAILED: $BAD"; exit 1; }
