import { invoke } from '@tauri-apps/api/core';
import { exists, stat } from '@tauri-apps/plugin-fs';
import { type } from 'arktype';
import { extractErrorMessage } from 'wellcrafted/error';
import { Ok, type Result, tryAsync } from 'wellcrafted/result';
import { WhisperingErr, type WhisperingError } from '$lib/result';
import type { ParakeetModelConfig } from './types';

/**
 * Pre-built Parakeet models available for download from GitHub releases.
 * These are NVIDIA NeMo models consisting of multiple ONNX files.
 */
export const PARAKEET_MODELS = [
	{
		id: 'parakeet-tdt-0.6b-v3-int8',
		name: 'Parakeet TDT 0.6B v3 (INT8)',
		description: 'Hızlı ve doğru NVIDIA NeMo modeli',
		size: '~670 MB',
		sizeBytes: 670_619_803, // Total size of all individual files
		engine: 'parakeet',
		directoryName: 'parakeet-tdt-0.6b-v3-int8',
		files: [
			{
				url: 'https://github.com/EpicenterHQ/epicenter/releases/download/models/parakeet-tdt-0.6b-v3-int8/config.json',
				filename: 'config.json',
				sizeBytes: 97,
			},
			{
				url: 'https://github.com/EpicenterHQ/epicenter/releases/download/models/parakeet-tdt-0.6b-v3-int8/decoder_joint-model.int8.onnx',
				filename: 'decoder_joint-model.int8.onnx',
				sizeBytes: 18_202_004,
			},
			{
				url: 'https://github.com/EpicenterHQ/epicenter/releases/download/models/parakeet-tdt-0.6b-v3-int8/encoder-model.int8.onnx',
				filename: 'encoder-model.int8.onnx',
				sizeBytes: 652_183_999,
			},
			{
				url: 'https://github.com/EpicenterHQ/epicenter/releases/download/models/parakeet-tdt-0.6b-v3-int8/nemo128.onnx',
				filename: 'nemo128.onnx',
				sizeBytes: 139_764,
			},
			{
				url: 'https://github.com/EpicenterHQ/epicenter/releases/download/models/parakeet-tdt-0.6b-v3-int8/vocab.txt',
				filename: 'vocab.txt',
				sizeBytes: 93_939,
			},
		],
	},
] as const satisfies readonly ParakeetModelConfig[];

const ParakeetErrorType = type({
	name: "'AudioReadError' | 'FfmpegNotFoundError' | 'ModelLoadError' | 'TranscriptionError'",
	message: 'string',
});

export const ParakeetTranscriptionServiceLive = {
	async transcribe(
		audioBlob: Blob,
		options: { modelPath: string },
	): Promise<Result<string, WhisperingError>> {
		// Pre-validation
		if (!options.modelPath) {
			return WhisperingErr({
				title: '📁 Model klasörü gerekli',
				description: 'Ayarlardan bir Parakeet model klasörü seçin.',
				action: {
					type: 'link',
					label: 'Modeli ayarla',
					href: '/settings/transcription',
				},
			});
		}

		// Check if model directory exists
		const { data: isExists } = await tryAsync({
			try: () => exists(options.modelPath),
			catch: () => Ok(false),
		});

		if (!isExists) {
			return WhisperingErr({
				title: '❌ Model klasörü bulunamadı',
				description: `"${options.modelPath}" model klasörü yok.`,
				action: {
					type: 'link',
					label: 'Model seç',
					href: '/settings/transcription',
				},
			});
		}

		// Check if it's actually a directory
		const { data: stats } = await tryAsync({
			try: () => stat(options.modelPath),
			catch: () => Ok(null),
		});

		if (!stats || !stats.isDirectory) {
			return WhisperingErr({
				title: '❌ Model yolu geçersiz',
				description:
					'Parakeet modeli, model dosyalarını içeren bir klasör olmalı.',
				action: {
					type: 'link',
					label: 'Model klasörü seç',
					href: '/settings/transcription',
				},
			});
		}

		// Convert audio blob to byte array
		const arrayBuffer = await audioBlob.arrayBuffer();
		const audioData = Array.from(new Uint8Array(arrayBuffer));

		// Call Tauri command to transcribe with Parakeet
		// Note: Parakeet doesn't support language selection, temperature, or prompt
		const result = await tryAsync({
			try: () =>
				invoke<string>('transcribe_audio_parakeet', {
					audioData: audioData,
					modelPath: options.modelPath,
				}),
			catch: (unknownError) => {
				const result = ParakeetErrorType(unknownError);
				if (result instanceof type.errors) {
					return WhisperingErr({
						title: '❌ Beklenmeyen Parakeet hatası',
						description: extractErrorMessage(unknownError),
						action: { type: 'more-details', error: unknownError },
					});
				}
				const error = result;

				switch (error.name) {
					case 'ModelLoadError':
						return WhisperingErr({
							title: '🤖 Model yüklenemedi',
							description: error.message,
							action: {
								type: 'more-details',
								error: new Error(error.message),
							},
						});

					case 'FfmpegNotFoundError':
						return WhisperingErr({
							title: '🛠️ FFmpeg bulunamadı',
							description:
								"Parakeet, ses biçimini dönüştürmek için FFmpeg'e ihtiyaç duyar. Önce FFmpeg'i onarın.",
							action: {
								type: 'link',
								label: "FFmpeg'i onar",
								href: '/install-ffmpeg',
							},
						});

					case 'AudioReadError':
						return WhisperingErr({
							title: '🔊 Ses okunamadı',
							description: error.message,
							action: {
								type: 'more-details',
								error: new Error(error.message),
							},
						});

					case 'TranscriptionError':
						return WhisperingErr({
							title: '❌ Yazıya çevrilemedi',
							description: error.message,
							action: {
								type: 'more-details',
								error: new Error(error.message),
							},
						});

					default:
						return WhisperingErr({
							title: '❌ Parakeet hatası',
							description: 'Beklenmeyen bir hata oluştu.',
							action: {
								type: 'more-details',
								error: new Error(String(error)),
							},
						});
				}
			},
		});

		return result;
	},
};

export type ParakeetTranscriptionService =
	typeof ParakeetTranscriptionServiceLive;
