#!/bin/sh
# Fetch the general-purpose test/benchmark corpus (Silesia, via a GitHub mirror) into $1 (default ./corpora).
# The synthetic corpus is generated locally by test/gen_corpus.py (see run-all.sh).
set -eu
DIR=${1:-corpora}
mkdir -p "$DIR"
if [ ! -d "$DIR/silesia-x" ]; then
  tmp=$(mktemp -d)
  git clone --depth 1 --quiet https://github.com/MiloszKrajewski/SilesiaCorpus "$tmp/src"
  mkdir -p "$DIR/silesia-x"
  for z in "$tmp"/src/*.zip; do unzip -q -o "$z" -d "$DIR/silesia-x"; done
  rm -rf "$tmp"
fi
ls "$DIR/silesia-x"
