<#
.SYNOPSIS
	Puts the FFmpeg that ships with the Windows app where Tauri expects it.

.DESCRIPTION
	`tauri.windows.conf.json` bundles it as an external binary, so it is
	installed as `ffmpeg.exe` next to the app. Every Windows build needs the
	file, `cargo check` included; run this once before the first one. Does
	nothing when the right file is already there.

	The file comes from build-ffmpeg.sh and is published on the fork with its
	sources. To move to another build, publish that one under a new tag, then
	change the tag and the checksum below.

.PARAMETER File
	Use an `ffmpeg.exe` already on disk instead of downloading it. It has to
	pass the same check, and stays where it is.
#>
param([string]$File)

$ErrorActionPreference = 'Stop'
# Windows PowerShell downloads many times slower while it draws the bar
$ProgressPreference = 'SilentlyContinue'

$Tag = 'ffmpeg-8.1.4-1'
$Sha256 = 'f88e093b4a92d72717710ebcb4dc291a0f55a07ae19ceecf330a547621cab1a6'

$Url = "https://github.com/osman-samil/epicenter/releases/download/$Tag/ffmpeg.exe"
$TargetDir = Join-Path (Split-Path -Parent $PSScriptRoot) 'src-tauri\binaries'
# Tauri wants the target triple in the name and drops it when installing
$Target = Join-Path $TargetDir 'ffmpeg-x86_64-pc-windows-msvc.exe'

function Assert-Sha256([string]$Path) {
	$actual = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
	if ($actual -ne $Sha256) {
		throw "SHA-256 mismatch for ${Path}: expected $Sha256, got $actual"
	}
}

if (Test-Path -LiteralPath $Target) {
	try {
		Assert-Sha256 $Target
	} catch {
		throw "Another file is in the way, delete it to fetch $Tag. $_"
	}
	Write-Host "FFmpeg is already in place: $Target"
	exit 0
}

$work = Join-Path ([IO.Path]::GetTempPath()) "whispering-ffmpeg-$([guid]::NewGuid())"
New-Item -ItemType Directory -Path $work | Out-Null
try {
	$exe = Join-Path $work 'ffmpeg.exe'
	if ($File) {
		Copy-Item -LiteralPath $File -Destination $exe
	} else {
		Write-Host "Downloading $Url"
		[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
		Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $exe
	}
	Assert-Sha256 $exe

	New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
	Move-Item -LiteralPath $exe -Destination $Target
	Write-Host "FFmpeg is in place: $Target"
} finally {
	Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
