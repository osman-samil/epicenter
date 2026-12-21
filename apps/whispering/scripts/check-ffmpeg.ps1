<#
.SYNOPSIS
	Checks that the FFmpeg that ships with the Windows app can prepare a
	recording for transcription.

.DESCRIPTION
	Runs the file `fetch-ffmpeg.ps1` put in place, by its full path, on a sound
	with a long pause in it. The options are the app's own recommended ones,
	read from its source. Fails unless the pause got shorter and the sound
	around it is still there.

.PARAMETER Ffmpeg
	The `ffmpeg.exe` to check instead, such as the one in an installed app.
#>
param([string]$Ffmpeg)

$ErrorActionPreference = 'Stop'

$App = Split-Path -Parent $PSScriptRoot
if (-not $Ffmpeg) {
	$Ffmpeg = Join-Path $App 'src-tauri\binaries\ffmpeg-x86_64-pc-windows-msvc.exe'
}
$Ffmpeg = (Resolve-Path -LiteralPath $Ffmpeg).ProviderPath

$source = Join-Path $App 'src\lib\services\desktop\recorder\ffmpeg.ts'
$match = [regex]::Match(
	[IO.File]::ReadAllText($source),
	"FFMPEG_DEFAULT_COMPRESSION_OPTIONS\s*=\s*'([^']+)'")
if (-not $match.Success) { throw "No recommended options found in $source" }
$options = $match.Groups[1].Value -split ' '

function Invoke-Ffmpeg {
	& $Ffmpeg -hide_banner -loglevel error -y @args
	if ($LASTEXITCODE -ne 0) { throw "FFmpeg failed with exit code $LASTEXITCODE" }
}

$work = Join-Path ([IO.Path]::GetTempPath()) "whispering-ffmpeg-check-$([guid]::NewGuid())"
New-Item -ItemType Directory -Path $work | Out-Null
try {
	$recording = Join-Path $work 'recording.wav'
	$compressed = Join-Path $work 'compressed.opus'
	$samples = Join-Path $work 'samples.raw'

	# Two seconds of sound, four of silence, two of sound
	Invoke-Ffmpeg -f lavfi -i "sine=frequency=300:duration=8,volume=volume=0:enable='between(t,2,6)'" -ar 48000 -ac 2 $recording
	Invoke-Ffmpeg -i $recording @options $compressed
	Invoke-Ffmpeg -i $compressed -f s16le -ar 16000 -ac 1 $samples

	$bytes = [IO.File]::ReadAllBytes($samples)
	$rate = 16000
	$blockSize = $rate / 100
	$total = [math]::Floor($bytes.Length / 2)
	$loudBlocks = 0
	for ($start = 0; $start + $blockSize -le $total; $start += $blockSize) {
		for ($i = $start; $i -lt $start + $blockSize; $i++) {
			if ([math]::Abs([int][BitConverter]::ToInt16($bytes, $i * 2)) -gt 1000) {
				$loudBlocks++
				break
			}
		}
	}
	$duration = $total / $rate
	$sound = $loudBlocks / 100
	$pause = $duration - $sound
	Write-Host ('{0}: 8 s in, {1:n2} s out, {2:n2} s of it sound' -f $Ffmpeg, $duration, $sound)

	if ($sound -lt 3.8 -or $sound -gt 4.2) { throw 'The four seconds of sound did not survive' }
	if ($pause -gt 1.5) { throw 'The four seconds of silence were not shortened' }
} finally {
	Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
