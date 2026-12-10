#!/usr/bin/env bash
# Builds the AAC decoder to WebAssembly and copies it to
# apps/parent/src/kiosk/aac.wasm, the file the parent loads and the
# repository keeps. With --check, builds it and fails unless the result is
# byte for byte the checked-in file (CI's `Check / WASM` job).
#
# Needs rustup: rust-toolchain.toml pins the compiler and target. Paths are
# remapped so the module is the same on every machine.
set -euo pipefail
cd "$(dirname "$0")"
here=$(pwd)
out=../src/kiosk/aac.wasm
registry="${CARGO_HOME:-$HOME/.cargo}/registry/src"
export RUSTFLAGS="--remap-path-prefix=$registry=/registry --remap-path-prefix=$here=/aac-wasm"
export SOURCE_DATE_EPOCH=0
cargo build --locked --release --target wasm32-unknown-unknown
built=target/wasm32-unknown-unknown/release/wakewright_aac.wasm
if [ "${1:-}" = --check ]; then
  if cmp -s "$built" "$out"; then
    echo "aac.wasm matches its source ($(wc -c < "$out") bytes)"
  else
    echo "aac.wasm does not match a build of apps/parent/aac-wasm: run apps/parent/aac-wasm/build.sh and commit the result" >&2
    exit 1
  fi
else
  cp "$built" "$out"
  echo "wrote $out ($(wc -c < "$out") bytes, sha256 $(sha256sum "$out" | cut -d' ' -f1))"
fi
