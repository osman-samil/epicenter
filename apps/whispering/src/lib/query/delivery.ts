import { Ok } from 'wellcrafted/result';
import { WHISPERING_RECORDINGS_PATHNAME } from '$lib/constants/app';
import { rpc } from '$lib/query';
import { defineMutation } from '$lib/query/client';
import type { WhisperingError } from '$lib/result';
import type { TextError } from '$lib/services/text';
import { settings } from '$lib/state/settings.svelte';

export const delivery = {
	/**
	 * Delivers transcript to the user according to their text output preferences.
	 *
	 * This mutation handles the complete delivery workflow for transcription results:
	 * 1. Shows a success toast with the transcript
	 * 2. Optionally copies text to clipboard based on user settings
	 * 3. Optionally writes text to cursor based on user settings
	 * 4. Provides fallback UI actions when automatic operations fail
	 *
	 * The user's preferences are read from:
	 * - `transcription.copyToClipboardOnSuccess` - Whether to auto-copy
	 * - `transcription.writeToCursorOnSuccess` - Whether to auto-write to cursor
	 *
	 * @param text - The transcript to deliver
	 * @param toastId - Unique ID for toast notifications to prevent duplicates
	 * @returns Result with no meaningful data (fire-and-forget operation)
	 *
	 * @example
	 * ```typescript
	 * // After transcription completes
	 * await rpc.delivery.deliverTranscriptionResult({
	 *   text: transcript,
	 *   toastId: nanoid()
	 * });
	 * ```
	 */
	deliverTranscriptionResult: defineMutation({
		mutationKey: ['delivery', 'deliverTranscriptionResult'],
		mutationFn: async ({
			text,
			toastId,
		}: {
			text: string;
			toastId: string;
		}) => {
			// Track what operations succeeded
			let copied = false;
			let written = false;

			// Shows transcription result and offers manual copy action
			const offerManualCopy = () =>
				rpc.notify.success({
					id: toastId,
					title: '📝 Metin hazır',
					description: text,
					outsideApp: true,
					action: {
						type: 'button',
						label: 'Panoya kopyala',
						onClick: async () => {
							const { error } = await rpc.text.copyToClipboard({
								text,
							});
							if (error) {
								// Report that manual copy attempt failed
								rpc.notify.error({
									title: 'Metin panoya kopyalanamadı',
									description: error.message,
									action: { type: 'more-details', error },
								});
								return;
							}
							// Confirm manual copy succeeded
							rpc.notify.success({
								id: toastId,
								title: 'Metin panoya kopyalandı',
								description: text,
							});
						},
					},
				});

			// Warns that automatic copy failed
			const warnAutoCopyFailed = (error: TextError) => {
				rpc.notify.warning({
					title: 'Panoya kopyalanamadı',
					description: error.message,
					action: { type: 'more-details', error },
				});
			};

			// Warns that write to cursor failed
			const warnWriteToCursorFailed = (error: TextError | WhisperingError) => {
				if (error.name === 'WhisperingError') {
					rpc.notify[error.severity](error);
					return;
				}
				rpc.notify.warning({
					title: 'Metin imlecin olduğu yere yazılamadı',
					description: error.message,
					action: { type: 'more-details', error },
				});
			};

			// Show appropriate success notification based on what succeeded
			const showSuccessNotification = () => {
				if (copied && written) {
					// Both operations succeeded
					rpc.notify.success({
						id: toastId,
						title:
							'📝 Metin hazır: panoya kopyalandı ve imlecin olduğu yere yazıldı',
						description: text,
						action: {
							type: 'link',
							label: 'Kayıtlara git',
							href: WHISPERING_RECORDINGS_PATHNAME,
						},
					});
				} else if (copied) {
					// Only copy succeeded
					rpc.notify.success({
						id: toastId,
						title: '📝 Metin hazır, panoya kopyalandı',
						description: text,
						// It doesn't show up anywhere by itself
						outsideApp: true,
						action: {
							type: 'link',
							label: 'Kayıtlara git',
							href: WHISPERING_RECORDINGS_PATHNAME,
						},
					});
				} else if (written) {
					// Only write succeeded
					rpc.notify.success({
						id: toastId,
						title: '📝 Metin hazır, imlecin olduğu yere yazıldı',
						description: text,
						action: {
							type: 'link',
							label: 'Kayıtlara git',
							href: WHISPERING_RECORDINGS_PATHNAME,
						},
					});
				} else {
					// Neither succeeded, offer manual copy
					offerManualCopy();
				}
			};

			// Main delivery flow - operations are independent

			// Check if user wants to copy to clipboard
			if (settings.get('output.transcription.clipboard')) {
				const { error: copyError } = await rpc.text.copyToClipboard({
					text,
				});
				if (!copyError) {
					copied = true;
				} else {
					warnAutoCopyFailed(copyError);
				}
			}

			// Check if user wants to write to cursor (independent of copy)
			if (settings.get('output.transcription.cursor')) {
				const { error: writeError } = await rpc.text.writeToCursor({
					text,
				});
				if (!writeError) {
					written = true;
					// Optionally simulate Enter keystroke after successful write
					if (settings.get('output.transcription.enter')) {
						const { error: enterError } =
							await rpc.text.simulateEnterKeystroke();
						if (enterError) {
							rpc.notify.warning({
								title: 'Enter tuşuna basılamadı',
								description: enterError.message,
								action: { type: 'more-details', error: enterError },
							});
						}
					}
				} else {
					warnWriteToCursorFailed(writeError);
				}
			}

			// Show appropriate notification
			showSuccessNotification();

			return Ok(undefined);
		},
	}),

	/**
	 * Delivers the transcript of a recording sent from the pending card: only
	 * to the clipboard, whatever the output preferences say. The user has
	 * moved on since recording it, so it is never typed where the cursor
	 * happens to be. The notice is silent (another recording may be running)
	 * and opens the recording. In Turkish, like the card.
	 */
	deliverToClipboard: defineMutation({
		mutationKey: ['delivery', 'deliverToClipboard'],
		mutationFn: async ({
			text,
			recordingId,
		}: {
			text: string;
			recordingId: string;
		}) => {
			const { error } = await rpc.text.copyToClipboard({ text });
			if (error) {
				rpc.notify.warning({
					title: 'Metin hazır, ama panoya kopyalanamadı',
					description: 'Metin kayıtla birlikte saklandı.',
					action: { type: 'more-details', error },
					persist: true,
					opensRecording: recordingId,
				});
				return Ok(undefined);
			}
			rpc.notify.success({
				title: 'Metin hazır, panoya kopyalandı',
				// Windows doesn't show a notification that is too long
				description: text.length > 200 ? `${text.slice(0, 200)}…` : text,
				opensRecording: recordingId,
			});
			return Ok(undefined);
		},
	}),

	/**
	 * Delivers transformed text to the user according to their text output preferences.
	 *
	 * This mutation handles the complete delivery workflow for transformation results:
	 * 1. Shows a success toast with the transformed text
	 * 2. Optionally copies text to clipboard based on user settings
	 * 3. Optionally writes text to cursor based on user settings
	 * 4. Provides fallback UI actions when automatic operations fail
	 *
	 * The user's preferences are read from:
	 * - `transformation.copyToClipboardOnSuccess` - Whether to auto-copy
	 * - `transformation.writeToCursorOnSuccess` - Whether to auto-write to cursor
	 *
	 * @param text - The transformed text to deliver
	 * @param toastId - Unique ID for toast notifications to prevent duplicates
	 * @returns Result with no meaningful data (fire-and-forget operation)
	 *
	 * @example
	 * ```typescript
	 * // After transformation completes
	 * await rpc.delivery.deliverTransformationResult({
	 *   text: transformedText,
	 *   toastId: nanoid()
	 * });
	 * ```
	 */
	deliverTransformationResult: defineMutation({
		mutationKey: ['delivery', 'deliverTransformationResult'],
		mutationFn: async ({
			text,
			toastId,
		}: {
			text: string;
			toastId: string;
		}) => {
			// Track what operations succeeded
			let copied = false;
			let written = false;

			// Shows transformation result and offers manual copy action
			const offerManualCopy = () =>
				rpc.notify.success({
					id: toastId,
					title: '🔄 Dönüşüm tamamlandı',
					description: text,
					outsideApp: true,
					action: {
						type: 'button',
						label: 'Panoya kopyala',
						onClick: async () => {
							const { error } = await rpc.text.copyToClipboard({
								text,
							});
							if (error) {
								// Report that manual copy attempt failed
								rpc.notify.error({
									title: 'Dönüştürülen metin panoya kopyalanamadı',
									description: error.message,
									action: { type: 'more-details', error },
								});
								return;
							}
							// Confirm manual copy succeeded
							rpc.notify.success({
								id: toastId,
								title: 'Dönüştürülen metin panoya kopyalandı',
								description: text,
							});
						},
					},
				});

			// Warns that automatic copy failed
			const warnAutoCopyFailed = (error: TextError) => {
				rpc.notify.warning({
					title: 'Panoya kopyalanamadı',
					description: error.message,
					action: { type: 'more-details', error },
				});
			};

			// Warns that write to cursor failed
			const warnWriteToCursorFailed = (error: TextError | WhisperingError) => {
				if (error.name === 'WhisperingError') {
					rpc.notify[error.severity](error);
					return;
				}
				rpc.notify.error({
					title: 'Dönüştürülen metin imlecin olduğu yere yazılamadı',
					description: error.message,
					action: { type: 'more-details', error },
				});
			};

			// Show appropriate success notification based on what succeeded
			const showSuccessNotification = () => {
				if (copied && written) {
					// Both operations succeeded
					rpc.notify.success({
						id: toastId,
						title:
							'🔄 Dönüşüm tamamlandı: panoya kopyalandı ve imlecin olduğu yere yazıldı',
						description: text,
						action: {
							type: 'link',
							label: 'Kayıtlara git',
							href: WHISPERING_RECORDINGS_PATHNAME,
						},
					});
				} else if (copied) {
					// Only copy succeeded
					rpc.notify.success({
						id: toastId,
						title: '🔄 Dönüşüm tamamlandı, panoya kopyalandı',
						description: text,
						outsideApp: true,
						action: {
							type: 'link',
							label: 'Kayıtlara git',
							href: WHISPERING_RECORDINGS_PATHNAME,
						},
					});
				} else if (written) {
					// Only write succeeded
					rpc.notify.success({
						id: toastId,
						title: '🔄 Dönüşüm tamamlandı, imlecin olduğu yere yazıldı',
						description: text,
						action: {
							type: 'link',
							label: 'Kayıtlara git',
							href: WHISPERING_RECORDINGS_PATHNAME,
						},
					});
				} else {
					// Neither succeeded, offer manual copy
					offerManualCopy();
				}
			};

			// Main delivery flow - operations are independent

			// Check if user wants to copy to clipboard
			if (settings.get('output.transformation.clipboard')) {
				const { error: copyError } = await rpc.text.copyToClipboard({
					text,
				});
				if (!copyError) {
					copied = true;
				} else {
					warnAutoCopyFailed(copyError);
				}
			}

			// Check if user wants to write to cursor (independent of copy)
			if (settings.get('output.transformation.cursor')) {
				const { error: writeError } = await rpc.text.writeToCursor({
					text,
				});
				if (!writeError) {
					written = true;
					// Optionally simulate Enter keystroke after successful write
					if (settings.get('output.transformation.enter')) {
						const { error: enterError } =
							await rpc.text.simulateEnterKeystroke();
						if (enterError) {
							rpc.notify.warning({
								title: 'Enter tuşuna basılamadı',
								description: enterError.message,
								action: { type: 'more-details', error: enterError },
							});
						}
					}
				} else {
					warnWriteToCursorFailed(writeError);
				}
			}

			// Show appropriate notification
			showSuccessNotification();

			return Ok(undefined);
		},
	}),
};
