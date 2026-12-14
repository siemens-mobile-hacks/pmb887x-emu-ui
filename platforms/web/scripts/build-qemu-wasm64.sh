#!/usr/bin/env bash
# build-qemu-wasm64.sh — one-shot build of the wasm64 TCG backend dist.
#
# Builds the emscripten wasm64 qemu (memory64, pthreads, ASYNCIFY) into
# build/qemu-wasm64/ and deploys qemu-system-arm.{js,wasm} into
# site/dist/ (the emulator page's dist).
#
# Keep a 32-bit memory index with i64 pointers. The upstream backend
# supports both index widths. The browser uses the 32-bit one to allow
# guard-page bounds checks on desktop V8.
#
# Prereqs (already present in this tree):
#   - build/deps/emsdk (emsdk env + wasm64 sysroot under build/deps/target)
#   - qemu (submodule) on the wasm-browser-port branch, which carries the
#     wasm64 backend this script builds; platforms/web/scripts/build-qemu.sh
#     initializes it
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
WEB_DIR="$ROOT"
source "$ROOT/scripts/build-dirs.sh"
cd "$ROOT"

source "$DEPS_ROOT/emsdk/emsdk_env.sh" >/dev/null
export CPATH="$DEPS_ROOT/target/include"
export PKG_CONFIG_PATH="$DEPS_ROOT/target/lib/pkgconfig"
# emconfigure overwrites PKG_CONFIG_PATH with EM_PKG_CONFIG_PATH, empty if
# unset (emscripten tools/building.py, get_building_env), so the line above is
# invisible to configure on its own.
export EM_PKG_CONFIG_PATH="$PKG_CONFIG_PATH"

SRC="$QEMU_SRC_DIR"

# clang/lld still emit wasm64 with i64 pointers, Binaryen lowers the memory
# to wasm32 at link (-sMEMORY64=2), and the JIT backend wraps the addresses
# in the code it emits itself, which Binaryen never sees.
#
# The deps under build/deps/target are built -sMEMORY64=1: emscripten
# compiles =1 and =2 identically (same wasm64 triple, same -mwasm64) and
# caches their system libraries in one wasm64-emscripten lib dir; only the
# link differs.
#
# The build dir is never reconfigured once it exists (the configure guard
# below), so a flags change means wiping build/qemu-wasm64 first.
BUILD_DIR="$BUILD/qemu-wasm64"
DIST="${WEB_DIST:-site/dist}"

if [ ! -f "$BUILD_DIR/build.ninja" ] || [ ! -f "$BUILD_DIR/meson-private/coredata.dat" ]; then
  echo "== configuring $BUILD_DIR"
  mkdir -p "$BUILD_DIR"
  ( cd "$BUILD_DIR" && emconfigure "$SRC/configure" \
      --static \
      --cpu=wasm64 \
      --enable-wasm64-32bit-address-limit \
      --target-list=arm-softmmu \
      --without-default-features \
      --enable-system \
      --enable-tcg \
      --enable-pixman \
      --with-coroutine=wasm \
      --disable-tools \
      --disable-docs \
      --disable-install-blobs \
      --disable-werror \
      -Dcpp_std=gnu++20 \
      --extra-cflags="-O3 -pthread -DWASM_BIGINT -sMEMORY64=2" )
fi
bash platforms/web/scripts/check-wasm-eh.sh "$BUILD_DIR"

# QEMU derives ASYNCIFY_ONLY from coroutine annotations in the linked
# probe. Keep its unwind import, plus the runtime exports the page uses.
LA="['-O3','-pthread','-sGLOBAL_BASE=262144','--emit-symbol-map','-sASYNCIFY=1','-sPROXY_TO_PTHREAD=1','-sFORCE_FILESYSTEM','-sALLOW_TABLE_GROWTH','-sTOTAL_MEMORY=2GB','-sWASM_BIGINT','-sEXPORT_ES6=1','-sASYNCIFY_IMPORTS=coroutine_wasm_unwind','-sEXPORTED_RUNTIME_METHODS=addFunction,removeFunction,TTY,FS,ENV,HEAPU8','-sEXIT_RUNTIME=1']"
# qom_cast_debug: OBJECT_CHECK() casts assert the QOM type on every call —
# the display path (lcd_transfer, the LCD/SSI pin handlers) does that per
# FIFO word (~1.6 % of the vCPU in a redrawing J2ME app); a release build
# does not need it
# A command-line -D is the one route a cross file loaded later cannot
# override, which is why every flag that has to survive goes through here.
# (qemu's configure pins meson's optimization to -O2 through the same
# built-in option; -O3 was measured a tie in round thirty-seven and
# rejected — see doc/performance-handoff.md (git history) § Open items.)
# Use the Meson installed by QEMU configure, even without a system Meson.
( cd "$BUILD_DIR" && PATH="$BUILD_DIR/pyvenv/bin:$PATH" meson configure -Dwasm64_32bit_address_limit=true -Dc_link_args="$LA" -Dcpp_link_args="$LA" -Dqom_cast_debug=false >/dev/null )

echo "== ninja qemu-system-arm.js"
# taken before the build, so an edit made while it runs cannot be claimed
SRC_ID="$(bash scripts/qemu-source-id.sh "$BUILD_DIR")"
ninja -C "$BUILD_DIR" qemu-system-arm.js

echo "== deploy -> $DIST"
bash platforms/web/scripts/deploy-dist.sh "$BUILD_DIR" "$DIST" "$SRC_ID"
# The lockstep fold reads the insn budget + grid from the URL (ls-* params).
ls -la "$DIST"/qemu-system-arm.{js,wasm}
echo "== done. Serve: node tools/dev/serve.mjs   Run: node tools/checks/lockstep-wasm.mjs --runs 3"
