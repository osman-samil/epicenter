import { appDataDir, join } from '@tauri-apps/api/path';
import { exists, remove, writeFile } from '@tauri-apps/plugin-fs';
import { nanoid } from 'nanoid/non-secure';
import {
	defineErrors,
	extractErrorMessage,
	type InferErrors,
} from 'wellcrafted/error';
import { Err, Ok, tryAsync } from 'wellcrafted/result';
import { asShellCommand, CommandServiceLive } from './command';
import { FsServiceLive } from './fs';
import { getFileExtensionFromFfmpegOptions } from './recorder/ffmpeg';

export const FfmpegError = defineErrors({
	InstallCheckFailed: ({ cause }: { cause: unknown }) => ({
		message: `Failed to check FFmpeg installation: ${extractErrorMessage(cause)}`,
		cause,
	}),
	VerifyFailed: ({ cause }: { cause: unknown }) => ({
		message: `Failed to verify temp file accessibility: ${extractErrorMessage(cause)}`,
		cause,
	}),
	CompressFailed: ({ cause }: { cause: unknown }) => ({
		message: `Failed to compress audio: ${extractErrorMessage(cause)}`,
		cause,
	}),
});
export type FfmpegError = InferErrors<typeof FfmpegError>;

/** What FFmpeg's `-progress` report says it wrote */
export type FfmpegOutputLength =
	| { kind: 'seconds'; seconds: number }
	/** Finished without an output timestamp (`out_time_us=N/A`): no audio
	 * packets, for presets known to write audio when there is any */
	| { kind: 'no-timestamp' }
	/** The report didn't finish or had no usable time */
	| { kind: 'unknown' };

/**
 * Reads the output length from `-progress` output: key=value lines in blocks
 * that each end with `progress=continue` or `progress=end`. Only the final
 * (`progress=end`) block counts; an earlier block's value is never used.
 */
export function parseFfmpegOutputLength(stdout: string): FfmpegOutputLength {
	const lines = stdout.split(/\r?\n/).map((line) => line.trim());
	let end = lines.length - 1;
	while (end >= 0 && lines[end] !== 'progress=end') end--;
	if (end < 0) return { kind: 'unknown' };

	let start = end - 1;
	while (start >= 0 && !lines[start]?.startsWith('progress=')) start--;
	const value = lines
		.slice(start + 1, end)
		.find((line) => line.startsWith('out_time_us='))
		?.slice('out_time_us='.length);

	if (value === undefined) return { kind: 'unknown' };
	if (value === 'N/A') return { kind: 'no-timestamp' };
	const microseconds = Number(value);
	return value !== '' && Number.isFinite(microseconds) && microseconds >= 0
		? { kind: 'seconds', seconds: microseconds / 1_000_000 }
		: { kind: 'unknown' };
}

/** Whether compressed audio holds any audio, as far as FFmpeg can tell */
export type CompressedAudio =
	| { kind: 'some'; seconds: number }
	/** No audio packets were written */
	| { kind: 'none' }
	/** Couldn't be told */
	| { kind: 'unknown' };

/**
 * What a compressed file holds. A positive written length is audio; no
 * output timestamp at all means no audio packets were written (measured
 * with Opus, Vorbis, MP3, AAC and PCM: even one sample gets a timestamp).
 * Anything else (a zero or missing length) is checked by decoding the file's
 * first audio stream, so a cover image's length doesn't count; a decode that
 * fails, as opening a packetless Opus file does, leaves it unknown.
 */
async function audioInOutput(
	written: FfmpegOutputLength,
	outputPath: string,
): Promise<CompressedAudio> {
	if (written.kind === 'seconds' && written.seconds > 0) {
		return { kind: 'some', seconds: written.seconds };
	}
	if (written.kind === 'no-timestamp') return { kind: 'none' };

	const { data: result, error } = await CommandServiceLive.execute(
		asShellCommand(
			`ffmpeg -nostats -v error -progress pipe:1 -i "${outputPath}" -map 0:a:0 -f null -`,
		),
	);
	if (error || result.code !== 0) return { kind: 'unknown' };
	const decoded = parseFfmpegOutputLength(result.stdout);
	if (decoded.kind === 'seconds' && decoded.seconds > 0) {
		return { kind: 'some', seconds: decoded.seconds };
	}
	if (decoded.kind === 'no-timestamp') return { kind: 'none' };
	// Zero alone doesn't prove there is nothing
	return { kind: 'unknown' };
}

export const FfmpegServiceLive = {
	/**
	 * Checks if FFmpeg is installed on the system.
	 * @returns Ok(true) if installed, Ok(false) if not installed.
	 */
	async checkInstalled() {
		const { data: shellFfmpegProcess, error: shellFfmpegError } =
			await tryAsync({
				try: async () => {
					const { data: result, error: commandError } =
						await CommandServiceLive.execute(asShellCommand('ffmpeg -version'));

					if (commandError) throw commandError;
					return result;
				},
				catch: (error) => FfmpegError.InstallCheckFailed({ cause: error }),
			});

		if (shellFfmpegError) return Err(shellFfmpegError);
		return Ok(shellFfmpegProcess.code === 0);
	},

	/**
	 * Compresses an audio blob using FFmpeg with the specified compression options.
	 * Creates temporary files for processing and returns a compressed audio blob.
	 *
	 * @param blob - The input audio blob to compress
	 * @param compressionOptions - FFmpeg compression options (e.g., "-c:a libopus -b:a 32k -ar 16000 -ac 1")
	 * @param options.inputPath - A file already holding the blob's audio: FFmpeg
	 * reads it directly instead of a temporary copy, and it is never deleted
	 * @returns A Result containing the compressed blob and whether it holds
	 * any audio ({@link CompressedAudio}), or an error
	 */
	async compressAudioBlob(
		blob: Blob,
		compressionOptions: string,
		{ inputPath: existingInputPath }: { inputPath?: string } = {},
	) {
		return await tryAsync({
			try: async () => {
				// Generate unique filenames for temporary files
				const sessionId = nanoid();
				const tempDir = await appDataDir();
				// A temporary input copy only when no file was given; only files
				// created here are cleaned up
				const ownsInput = existingInputPath === undefined;
				const inputPath =
					existingInputPath ??
					(await join(tempDir, `compression_input_${sessionId}.wav`));

				// Determine output extension and path based on compression options
				const outputExtension =
					getFileExtensionFromFfmpegOptions(compressionOptions);
				const outputPath = await join(
					tempDir,
					`compression_output_${sessionId}.${outputExtension}`,
				);

				try {
					if (ownsInput) {
						// Write input blob to temporary file
						const inputContents = new Uint8Array(await blob.arrayBuffer());
						await writeFile(inputPath, inputContents);

						// Verify file is accessible (forces OS flush on Windows)
						const { error: verifyError } = await tryAsync({
							try: () => FsServiceLive.pathToBlob(inputPath),
							catch: (error) => FfmpegError.VerifyFailed({ cause: error }),
						});
						if (verifyError) throw new Error(verifyError.message);
					}

					// Build FFmpeg command for compression using the utility function
					const command = buildCompressionCommand({
						inputPath,
						compressionOptions,
						outputPath,
					});

					// Execute FFmpeg compression command
					const { data: result, error: commandError } =
						await CommandServiceLive.execute(asShellCommand(command));
					if (commandError) {
						throw new Error(
							`FFmpeg compression failed: ${commandError.message}`,
						);
					}

					// Check if FFmpeg command was successful
					if (result.code !== 0) {
						throw new Error(
							`FFmpeg compression failed with exit code ${result.code}: ${result.stderr}`,
						);
					}

					// Verify output file exists
					const outputExists = await exists(outputPath);
					if (!outputExists) {
						throw new Error(
							'FFmpeg compression completed but output file was not created',
						);
					}

					// Read compressed file back as blob
					const { data: compressedBlob, error: readError } =
						await FsServiceLive.pathToBlob(outputPath);
					if (readError) {
						throw new Error(
							`Failed to read compressed audio file: ${readError.message}`,
						);
					}

					// Checked before the file is removed below
					const audio = await audioInOutput(
						parseFfmpegOutputLength(result.stdout),
						outputPath,
					);
					return { blob: compressedBlob, audio };
				} finally {
					// Clean up temporary files
					await tryAsync({
						try: async () => {
							if (ownsInput && (await exists(inputPath))) {
								await remove(inputPath);
							}
							if (await exists(outputPath)) await remove(outputPath);
						},
						catch: () => Ok(undefined), // Ignore cleanup errors
					});
				}
			},
			catch: (error) => FfmpegError.CompressFailed({ cause: error }),
		});
	},
};

export type FfmpegService = typeof FfmpegServiceLive;

/**
 * Builds a complete FFmpeg compression command string.
 * Creates a command that compresses an input audio file using the specified options.
 *
 * @param inputPath - Path to the input audio file
 * @param compressionOptions - FFmpeg compression options
 * @param outputPath - Path to the output compressed file
 * @returns Complete FFmpeg compression command string
 *
 * @example
 * buildCompressionCommand({ inputPath: 'input.wav', compressionOptions: '-c:a libopus -b:a 32k', outputPath: 'output.opus' })
 * // returns: 'ffmpeg -nostats -progress pipe:1 -i "input.wav" -c:a libopus -b:a 32k "output.opus"'
 */
function buildCompressionCommand({
	inputPath,
	compressionOptions,
	outputPath,
}: {
	inputPath: string;
	compressionOptions: string;
	outputPath: string;
}) {
	// Build command parts. The progress report on stdout gives the written
	// length (global options, so they go before the input).
	const parts = [
		'ffmpeg',
		'-nostats',
		'-progress',
		'pipe:1',
		'-i',
		`"${inputPath}"`,
		compressionOptions.trim(),
		`"${outputPath}"`,
	].filter((part) => part); // Remove empty strings

	return parts.join(' ');
}
