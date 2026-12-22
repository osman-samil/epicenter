#!/usr/bin/env bash
#
# Builds the FFmpeg that ships with the Windows app: x64, one static
# executable, LGPL 2.1 or later.
#
#   ./build-ffmpeg.sh <output directory>
#
# Needs Docker, and works from Git Bash. The directory gets `ffmpeg.exe` and
# everything its licenses ask us to publish next to it: the sources it was
# built from and this script. fetch-ffmpeg.ps1 downloads the published result,
# so this only runs again to change the build.
#
# FFmpeg keeps all of its own codecs and filters, so any file a user drops in
# still opens. The only libraries added are the ones the app's presets and
# recording formats use: Opus, LAME, Vorbis (with Ogg), and zlib for the PNG
# covers of MP3 files. Every library added here also needs its license in
# src-tauri/resources/ffmpeg.

set -euo pipefail

IMAGE='debian:trixie@sha256:db311a288aef4e4e0a3c2c1de9a948150774c7a16ac449fc117c899faff8902c'

SOURCES='
8155bdaf6640bfcec206d543a152832d1737a225eb64edf7d9e4f912f0f04bac https://ffmpeg.org/releases/ffmpeg-8.1.4.tar.xz
6ffcb593207be92584df15b32466ed64bbec99109f007c82205f0194572411a1 https://downloads.xiph.org/releases/opus/opus-1.6.1.tar.gz
9e429838b6f7d222c1c8b13aba22adf51a3dbb5e85ef835a1a9dc3d17967bb11 https://downloads.sourceforge.net/project/lame/lame/4.1/lame-4.1.tar.gz
b33cc4934322bcbf6efcbacf49e3ca01aadbea4114ec9589d1b1e9d20f72954b https://downloads.xiph.org/releases/vorbis/libvorbis-1.3.7.tar.xz
5c8253428e181840cd20d41f3ca16557a9cc04bad4a3d04cce84808677fa1061 https://downloads.xiph.org/releases/ogg/libogg-1.3.6.tar.xz
4f11c512053d7bab8d9e9b89bde3575add3e4c50a383b42ef6cb837035fc5a7c https://zlib.net/zlib-1.4.tar.xz
'

if [ "${1:-}" != --in-container ]; then
	out=${1:?usage: build-ffmpeg.sh <output directory>}
	mkdir -p "$out"
	cp "$0" "$out/build-ffmpeg.sh"
	# `pwd -W` is Git Bash's Windows path, which Docker Desktop needs
	out=$(cd "$out" && { pwd -W 2>/dev/null || pwd; })
	MSYS_NO_PATHCONV=1 exec docker run --rm -v "$out:/out" "$IMAGE" \
		bash /out/build-ffmpeg.sh --in-container
fi

step() { echo "== $(date +%T) $*"; }
# Compilers are chatty; show what they said only when they fail
quietly() { "$@" >/tmp/log 2>&1 || { tail -n 40 /tmp/log; exit 1; }; }

step tools
export DEBIAN_FRONTEND=noninteractive
quietly apt-get update
quietly apt-get install -y --no-install-recommends \
	ca-certificates curl gcc gcc-mingw-w64-x86-64 libc6-dev make nasm pkg-config xz-utils

step sources
mkdir -p /build && cd /build
while read -r sha url; do
	[ -n "$sha" ] || continue
	archive=${url##*/}
	[ -f "/out/$archive" ] || curl -sSfL --retry 3 -o "/out/$archive" "$url"
	echo "$sha  /out/$archive" | sha256sum -c --quiet
	tar xf "/out/$archive"
done <<<"$SOURCES"

HOST=x86_64-w64-mingw32
DEPS=/deps
JOBS=-j$(nproc)
# GCC doesn't keep the stack aligned for AVX on Windows, and an aligned move
# to it crashes; have the assembler write unaligned ones
export CFLAGS='-O2 -Wa,-muse-unaligned-vector-move'
export PKG_CONFIG_LIBDIR=$DEPS/lib/pkgconfig
# The same sources give the same executable
export SOURCE_DATE_EPOCH=0

step zlib
cd /build/zlib-*/
quietly make "$JOBS" -f win32/Makefile.gcc PREFIX=$HOST- CFLAGS="$CFLAGS" libz.a
quietly make -f win32/Makefile.gcc PREFIX=$HOST- INCLUDE_PATH=$DEPS/include \
	LIBRARY_PATH=$DEPS/lib BINARY_PATH=$DEPS/bin install

library() {
	step "$1"
	cd /build/"$1"-*/
	shift
	quietly ./configure --host=$HOST --prefix=$DEPS --disable-shared --enable-static "$@"
	quietly make "$JOBS"
	quietly make install
}
library libogg
library libvorbis --disable-docs --disable-examples --disable-oggtest
library opus --disable-doc --disable-extra-programs
library lame --disable-frontend --disable-decoder

step ffmpeg
cd /build/ffmpeg-*/
quietly ./configure \
	--arch=x86_64 --target-os=mingw32 --enable-cross-compile --cross-prefix=$HOST- \
	--pkg-config=pkg-config --pkg-config-flags=--static \
	--disable-autodetect --disable-network \
	--disable-doc --disable-debug --disable-ffplay --disable-ffprobe \
	--enable-libopus --enable-libmp3lame --enable-libvorbis --enable-zlib \
	--extra-cflags="-I$DEPS/include $CFLAGS" \
	--extra-ldflags="-L$DEPS/lib -static -Wl,--no-insert-timestamp"
grep '^License:' /tmp/log
grep -q '^License: LGPL version 2.1 or later$' /tmp/log
quietly make "$JOBS" ffmpeg.exe
cp ffmpeg.exe /out/

step done
$HOST-gcc --version | head -n 1
sha256sum /out/ffmpeg.exe
