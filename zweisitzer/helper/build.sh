#!/usr/bin/env bash
# build.sh <output.so> [compiler options, e.g. -DTEST_NO_LEASE]
set -euo pipefail
OUT="$(realpath -m "$1")"; shift; cd "$(dirname "$0")"; T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
wayland-scanner client-header drm-lease-v1.xml "$T/drm-lease-v1.h"
wayland-scanner private-code drm-lease-v1.xml "$T/drm-lease-v1.c"
mkdir -p "$(dirname "$OUT")"
gcc -O2 -Wall -U_FORTIFY_SOURCE -shared -fPIC "$@" -I"$T" -o "$OUT.new" lease-shim.c "$T/drm-lease-v1.c" $(pkg-config --cflags --libs wayland-client) $(pkg-config --cflags sdl3) -ldl
mv "$OUT.new" "$OUT"        # in one step, so a running desktop keeps its old copy
