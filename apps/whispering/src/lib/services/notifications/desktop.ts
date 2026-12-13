import { invoke } from '@tauri-apps/api/core';
import {
	active,
	isPermissionGranted,
	removeActive,
	requestPermission,
	sendNotification,
} from '@tauri-apps/plugin-notification';
import { nanoid } from 'nanoid/non-secure';
import { Err, Ok, type Result, tryAsync } from 'wellcrafted/result';
import type { NotificationService, UnifiedNotificationOptions } from './types';
import {
	hashNanoidToNumber,
	NotificationError,
	toTauriNotification,
} from './types';

/**
 * Shows the app's own notification about a recording, which opens the
 * recording when clicked (Windows only). False when it wasn't shown.
 *
 * The plugin doesn't list it among its active notifications, so `clear`
 * leaves it be.
 */
async function showRecordingNotice(
	options: UnifiedNotificationOptions,
	recordingId: string,
): Promise<boolean> {
	const { error } = await tryAsync({
		try: () =>
			invoke('show_recording_notice', {
				title: options.title,
				body: options.description,
				recordingId,
			}),
		// Wrapped, so even a falsy reason counts as not shown
		catch: (cause) => Err({ cause }),
	});
	if (error) {
		console.warn(
			'[Notification] Recording notice not shown, using the plain one:',
			error.cause,
		);
		return false;
	}
	return true;
}

/**
 * Creates a desktop notification service implementation using Tauri's notification plugin.
 * Handles permission requests, notification display, and cleanup of active notifications.
 */
export function createNotificationServiceDesktop(): NotificationService {
	/**
	 * Removes a notification by its numeric ID from the active notifications list.
	 * Retrieves all active notifications, finds the matching one, and removes it if found.
	 *
	 * @param id - The numeric ID of the notification to remove
	 */
	const removeNotificationById = async (
		id: number,
	): Promise<Result<void, NotificationError>> => {
		const { data: activeNotifications, error: activeNotificationsError } =
			await tryAsync({
				try: async () => await active(),
				catch: (error) => NotificationError.ListActiveFailed({ cause: error }),
			});
		if (activeNotificationsError) return Err(activeNotificationsError);
		const matchingActiveNotification = activeNotifications.find(
			(notification) => notification.id === id,
		);
		if (matchingActiveNotification) {
			const { error: removeActiveError } = await tryAsync({
				try: async () => await removeActive([matchingActiveNotification]),
				catch: (error) => NotificationError.RemoveFailed({ id, cause: error }),
			});
			if (removeActiveError) return Err(removeActiveError);
		}
		return Ok(undefined);
	};

	return {
		/**
		 * Displays a desktop notification with the provided options.
		 * Generates a unique ID if none provided, requests permissions if needed,
		 * removes any existing notification with the same ID, then sends the new notification.
		 *
		 * @param options - Notification configuration including title, description, and optional ID
		 */
		async notify(options: UnifiedNotificationOptions) {
			const idStringified = options.id ?? nanoid();
			const id = hashNanoidToNumber(idStringified);

			await removeNotificationById(id);

			const { error: notifyError } = await tryAsync({
				try: async () => {
					let permissionGranted = await isPermissionGranted();
					if (!permissionGranted) {
						const permission = await requestPermission();
						permissionGranted = permission === 'granted';
					}
					if (!permissionGranted) return;
					// A notification about a recording opens it when clicked; where
					// that one can't be shown, the plugin's below is
					if (
						options.opensRecording &&
						(await showRecordingNotice(options, options.opensRecording))
					) {
						return;
					}
					const tauriOptions = toTauriNotification(options);
					sendNotification({
						...tauriOptions,
						id, // Override with our numeric id
					});
				},
				catch: (error) => NotificationError.SendFailed({ cause: error }),
			});
			if (notifyError) return Err(notifyError);
			return Ok(idStringified);
		},
		/**
		 * Clears a notification by its string ID.
		 * Converts the string ID to a numeric hash and removes the corresponding notification.
		 *
		 * @param idStringified - The string ID of the notification to clear
		 */
		clear: async (idStringified) => {
			const removeNotificationResult = await removeNotificationById(
				hashNanoidToNumber(idStringified),
			);
			return removeNotificationResult;
		},
	};
}
