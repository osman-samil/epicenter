#!/usr/bin/env bash
#
# Builds the FFmpeg that ships inside the macOS app, for the kind of Mac it
# runs on, from the sources of the Windows one (build-ffmpeg.sh, which also
# says what is in it and why). LGPL 2.1 or later.
#
#   ./build-ffmpeg-macos.sh
#
# Needs Xcode's command line tools, pkg-config, and nasm on Intel. The result
# goes where Tauri expects it; does nothing when a file is already there.

set -euo pipefail

app=$(cd "$(dirname "$0")/.." && pwd)
case $(uname -m) in
arm64) triple=aarch64-apple-darwin min=11.0 ;;
x86_64) triple=x86_64-apple-darwin min=10.15 ;;
esac
target="$app/src-tauri/binaries/ffmpeg-$triple"
if [ -f "$target" ]; then
	echo "FFmpeg is already in place: $target"
	exit 0
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
deps=$work/deps
jobs=-j$(sysctl -n hw.ncpu)
export MACOSX_DEPLOYMENT_TARGET=$min
export CFLAGS=-O2
export PKG_CONFIG_LIBDIR=$deps/lib/pkgconfig

step() { echo "== $(date +%T) $*"; }
quietly() { "$@" >"$work/log" 2>&1 || { tail -n 40 "$work/log"; exit 1; }; }

step sources
cd "$work"
base=https://github.com/osman-samil/epicenter/releases/download/ffmpeg-8.1.4-1
# The list in build-ffmpeg.sh, whose files are published there
sed -n "/^SOURCES='/,/^'/p" "$app/scripts/build-ffmpeg.sh" | grep '^[0-9a-f]\{64\} ' >sources
while read -r sha url; do
	archive=${url##*/}
	curl -sSfL --retry 3 -o "$archive" "$base/$archive"
	echo "$sha  $archive" | shasum -a 256 -c -
	tar xf "$archive"
done <sources

step zlib
cd "$work"/zlib-*/
quietly ./configure --static --prefix="$deps"
quietly make "$jobs" libz.a
quietly make install

library() {
	step "$1"
	cd "$work/$1"-*/
	shift
	quietly ./configure --prefix="$deps" --disable-shared --enable-static "$@"
	quietly make "$jobs"
	quietly make install
}
# An option of PowerPC days that Apple's linker no longer knows
sed -i '' 's/-force_cpusubtype_ALL//g' "$work"/libvorbis-*/configure

library libogg
library libvorbis --disable-docs --disable-examples --disable-oggtest
library opus --disable-doc --disable-extra-programs
library lame --disable-frontend --disable-decoder

step ffmpeg
cd "$work"/ffmpeg-*/
quietly ./configure \
	--pkg-config-flags=--static --disable-autodetect --disable-network \
	--disable-doc --disable-debug --disable-ffplay --disable-ffprobe \
	--enable-libopus --enable-libmp3lame --enable-libvorbis --enable-zlib \
	--extra-cflags="-I$deps/include" --extra-ldflags="-L$deps/lib"
grep '^License: LGPL version 2.1 or later$' "$work/log"
quietly make "$jobs" ffmpeg

# Only what every Mac has may be left to load
if otool -L ffmpeg | tail -n +2 | grep -vE '^[[:space:]]+(/usr/lib/|/System/Library/)'; then
	echo "FFmpeg needs a library that isn't part of macOS." >&2
	exit 1
fi

step check
options=$(sed -n "/FFMPEG_DEFAULT_COMPRESSION_OPTIONS =/,/;/p" \
	"$app/src/lib/services/desktop/recorder/ffmpeg.ts" | grep -o "'[^']*'" | tr -d "'")
[ -n "$options" ]
ffmpeg() { ./ffmpeg -hide_banner -loglevel error -y "$@"; }
# As in check-ffmpeg.ps1: of eight seconds, the four silent ones get shorter
ffmpeg -f lavfi -i "sine=frequency=300:duration=8,volume=volume=0:enable='between(t,2,6)'" \
	-ar 48000 -ac 2 "$work/recording.wav"
# shellcheck disable=SC2086
ffmpeg -i "$work/recording.wav" $options "$work/compressed.opus"
ffmpeg -i "$work/compressed.opus" -f s16le -ar 16000 -ac 1 "$work/samples.raw"
tenths=$(($(stat -f %z "$work/samples.raw") / 3200))
echo "8 s in, $tenths tenths of a second out"
[ "$tenths" -ge 38 ] && [ "$tenths" -le 57 ]

mkdir -p "$(dirname "$target")"
cp ffmpeg "$target"
step done
shasum -a 256 "$target"
