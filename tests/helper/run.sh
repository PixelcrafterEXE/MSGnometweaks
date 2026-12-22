#!/usr/bin/env bash
# Tests the preloaded helper with small programs that behave like the RDP client. Nothing becomes visible.
set -euo pipefail
cd "$(dirname "$0")"; B="$(realpath -m ../../build/tests)"; mkdir -p "$B"; F="$(pkg-config --cflags --libs sdl3)"
bash ../../helper/build.sh "$B/helper.so" -DTEST_NO_LEASE
gcc -shared -fPIC -o "$B/libcount.so" count.c $F -ldl
gcc -o "$B/last_picture" last_picture.c -L"$B" -lcount $F -Wl,-rpath,"$B"
gcc -o "$B/pointer" pointer.c $F
: >"$B/none"; export SDL_VIDEODRIVER=offscreen SDL_RENDER_DRIVER=software ZWEISITZER_DEVICES="$B/none"
# The helper removes itself from LD_PRELOAD for child processes, so set it directly on the program.
echo "== the last picture always appears"; timeout 50 env LD_PRELOAD="$B/helper.so:$B/libcount.so" "$B/last_picture"
echo "== the pointer moves between monitors"; timeout 30 env LD_PRELOAD="$B/helper.so" "$B/pointer"
