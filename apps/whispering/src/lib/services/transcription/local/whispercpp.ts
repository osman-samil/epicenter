import { invoke } from '@tauri-apps/api/core';
import { exists, stat } from '@tauri-apps/plugin-fs';
import { type } from 'arktype';
import { extractErrorMessage } from 'wellcrafted/error';
import { Ok, type Result, tryAsync } from 'wellcrafted/result';
import { WhisperingErr, type WhisperingError } from '$lib/result';

import { isModelFileSizeValid, type WhisperModelConfig } from './types';

/**
 * Pre-built Whisper models available for download from Hugging Face.
 * These are ggml-format models compatible with whisper.cpp.
 */
export const WHISPER_MODELS = [
	{
		id: 'tiny',
		name: 'Tiny',
		description: 'En hızlı, temel doğruluk',
		size: '78 MB',
		sizeBytes: 77_691_713,
		engine: 'whispercpp',
		file: {
			url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin',
			filename: 'ggml-tiny.bin',
		},
	},
	{
		id: 'small-q5_1',
		name: 'Small (küçültülmüş)',
		description: "Small'a yakın doğruluk, daha az yer kaplar",
		size: '190 MB',
		sizeBytes: 190_085_487,
		engine: 'whispercpp',
		file: {
			url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin',
			filename: 'ggml-small-q5_1.bin',
		},
	},
	{
		id: 'small',
		name: 'Small',
		description: 'Hızlı, doğruluğu iyi',
		size: '488 MB',
		sizeBytes: 487_601_967,
		engine: 'whispercpp',
		file: {
			url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin',
			filename: 'ggml-small.bin',
		},
	},
	{
		id: 'large-v3-turbo-q5_0',
		name: 'Large v3 Turbo (küçültülmüş)',
		description: 'En doğruya yakın, daha az yer kaplar',
		size: '574 MB',
		sizeBytes: 574_041_195,
		engine: 'whispercpp',
		file: {
			url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin',
			filename: 'ggml-large-v3-turbo-q5_0.bin',
		},
	},
	{
		id: 'medium',
		name: 'Medium',
		description: 'Hız ve doğruluk dengeli',
		size: '1.5 GB',
		sizeBytes: 1_533_763_059,
		engine: 'whispercpp',
		file: {
			url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-medium.bin',
			filename: 'ggml-medium.bin',
		},
	},
	{
		id: 'large-v3-turbo',
		name: 'Large v3 Turbo',
		description: 'En doğru, daha yavaş',
		size: '1.6 GB',
		sizeBytes: 1_624_555_275,
		engine: 'whispercpp',
		file: {
			url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin',
			filename: 'ggml-large-v3-turbo.bin',
		},
	},
] as const satisfies readonly WhisperModelConfig[];

const WhisperCppErrorType = type({
	name: "'AudioReadError' | 'FfmpegNotFoundError' | 'GpuError' | 'ModelLoadError' | 'TranscriptionError'",
	message: 'string',
});

export const WhisperCppTranscriptionServiceLive = {
	async transcribe(
		audioBlob: Blob,
		options: {
			outputLanguage: string;
			modelPath: string;
			prompt: string;
		},
	): Promise<Result<string, WhisperingError>> {
		// Pre-validation
		if (!options.modelPath) {
			return WhisperingErr({
				title: '📁 Model dosyası gerekli',
				description: 'Ayarlardan bir Whisper model dosyası seçin.',
				action: {
					type: 'link',
					label: 'Modeli ayarla',
					href: '/settings/transcription',
				},
			});
		}

		// Check if model file exists
		const { data: isExists } = await tryAsync({
			try: () => exists(options.modelPath),
			catch: () => Ok(false),
		});

		if (!isExists) {
			return WhisperingErr({
				title: '❌ Model dosyası bulunamadı',
				description: `"${options.modelPath}" model dosyası yok.`,
				action: {
					type: 'link',
					label: 'Model seç',
					href: '/settings/transcription',
				},
			});
		}

		// Check for corrupted/incomplete model files
		const modelConfig = WHISPER_MODELS.find((m) =>
			options.modelPath.endsWith(m.file.filename),
		);
		if (modelConfig) {
			const { data: fileStats } = await tryAsync({
				try: () => stat(options.modelPath),
				catch: () => Ok(null),
			});
			if (
				fileStats &&
				!isModelFileSizeValid(fileStats.size, modelConfig.sizeBytes)
			) {
				return WhisperingErr({
					title: '⚠️ Model dosyası bozuk görünüyor',
					description: `Model dosyası ${Math.round(fileStats.size / 1000000)} MB ama ~${Math.round(modelConfig.sizeBytes / 1000000)} MB olmalı. Genellikle indirme yarım kalınca olur. Modeli silip yeniden indirin.`,
					action: {
						type: 'link',
						label: 'Modeli yeniden indir',
						href: '/settings/transcription',
					},
				});
			}
		}

		// Convert audio blob to byte array
		const arrayBuffer = await audioBlob.arrayBuffer();
		const audioData = Array.from(new Uint8Array(arrayBuffer));

		// Call Tauri command to transcribe with whisper-cpp
		// Note: temperature is not supported by local models (transcribe-rs)
		const result = await tryAsync({
			try: () =>
				invoke<string>('transcribe_audio_whisper', {
					audioData: audioData,
					modelPath: options.modelPath,
					language:
						options.outputLanguage === 'auto' ? null : options.outputLanguage,
					initialPrompt: options.prompt || null,
				}),
			catch: (unknownError) => {
				const result = WhisperCppErrorType(unknownError);
				if (result instanceof type.errors) {
					return WhisperingErr({
						title: '❌ Beklenmeyen Whisper C++ hatası',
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

					case 'GpuError':
						return WhisperingErr({
							title: '🎮 Ekran kartı hatası',
							description: error.message,
							action: {
								type: 'link',
								label: 'Ayarları aç',
								href: '/settings/transcription',
							},
						});

					case 'FfmpegNotFoundError':
						return WhisperingErr({
							title: '🛠️ Bu kayıt biçimi için FFmpeg gerekli',
							description:
								"Bu kayıt sıkıştırılmış bir biçimde (webm/ogg/mp4) ve FFmpeg gerektiriyor. Önce FFmpeg'i onarın.",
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
							title: '❌ Whisper C++ hatası',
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

export type WhisperCppTranscriptionService =
	typeof WhisperCppTranscriptionServiceLive;
