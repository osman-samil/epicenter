import {
	defineErrors,
	extractErrorMessage,
	type InferErrors,
} from 'wellcrafted/error';
import type { Result } from 'wellcrafted/result';

export const DownloadError = defineErrors({
	SaveDialogFailed: ({ cause }: { cause: unknown }) => ({
		message: `Kaydetme penceresi açılamadı: ${extractErrorMessage(cause)}`,
		cause,
	}),
	SaveCancelled: () => ({
		message: 'Kaydın yazılacağı yeri seçin.',
	}),
	WriteFailed: ({ cause }: { cause: unknown }) => ({
		message: `Dosya yazılamadı: ${extractErrorMessage(cause)}`,
		cause,
	}),
	BrowserDownloadFailed: ({ cause }: { cause: unknown }) => ({
		message: `Tarayıcıda indirilemedi: ${extractErrorMessage(cause)}`,
		cause,
	}),
});
export type DownloadError = InferErrors<typeof DownloadError>;

export type DownloadService = {
	downloadBlob: (args: {
		name: string;
		blob: Blob;
	}) => Promise<Result<void, DownloadError>>;
};
