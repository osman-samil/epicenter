import {
	defineErrors,
	extractErrorMessage,
	type InferErrors,
} from 'wellcrafted/error';
import { Ok, type Result, tryAsync } from 'wellcrafted/result';
import { WHISPER_RECOMMENDED_MEDIA_TRACK_CONSTRAINTS } from '$lib/constants/audio';
import type {
	Device,
	DeviceAcquisitionOutcome,
	DeviceIdentifier,
	UpdateStatusMessageFn,
} from '$lib/services/types';
import { asDeviceIdentifier } from '$lib/services/types';

const DeviceStreamError = defineErrors({
	PermissionDenied: ({ cause }: { cause: unknown }) => ({
		message: `Mikrofonları görmek için izin gerekiyor. İzinleri denetleyip yeniden deneyin. ${extractErrorMessage(cause)}`,
		cause,
	}),
	DeviceConnectionFailed: ({
		deviceId,
		cause,
	}: {
		deviceId: string;
		cause: unknown;
	}) => ({
		message: `Seçilen mikrofona bağlanılamadı. Başka bir uygulama kullanıyor, bağlantısı kesilmiş ya da izni yok olabilir. ${extractErrorMessage(cause)}`,
		deviceId,
		cause,
	}),
	EnumerationFailed: () => ({
		message:
			'Kayıt cihazları listelenemedi. Ses cihazlarına erişim izni verdiğinizden emin olun.',
	}),
	NoDevicesFound: () => ({
		message:
			'Kullanılabilir mikrofon bulunamadı. Bağlantıları denetleyip yeniden deneyin.',
	}),
	PreferredDeviceUnavailable: () => ({
		message:
			'Hiçbir mikrofona bağlanılamadı. Takılı olduklarından emin olup yeniden deneyin.',
	}),
});
type DeviceStreamError = InferErrors<typeof DeviceStreamError>;

/**
 * Check if we already have microphone permissions granted.
 * Uses Permissions API if available, otherwise returns false to trigger proper permission flow.
 */
async function hasExistingAudioPermission(): Promise<boolean> {
	// Try the Permissions API first (not all browsers support it)
	if ('permissions' in navigator) {
		const { data: permissionStatus, error } = await tryAsync({
			try: async () => {
				const permissionStatus = await navigator.permissions.query({
					name: 'microphone',
				});
				return permissionStatus;
			},
			catch: (error) => DeviceStreamError.PermissionDenied({ cause: error }),
		});
		if (!error) return permissionStatus.state === 'granted';
	}

	// Return false to let the actual getUserMedia call handle permissions
	// This avoids unnecessary stream creation just for checking
	return false;
}

export async function enumerateDevices(): Promise<
	Result<Device[], DeviceStreamError>
> {
	const hasPermission = await hasExistingAudioPermission();
	if (!hasPermission) {
		// extension.openWhisperingTab({});
	}
	return tryAsync({
		try: async () => {
			const allAudioDevicesStream = await navigator.mediaDevices.getUserMedia({
				audio: WHISPER_RECOMMENDED_MEDIA_TRACK_CONSTRAINTS,
			});
			const devices = await navigator.mediaDevices.enumerateDevices();
			for (const track of allAudioDevicesStream.getTracks()) {
				track.stop();
			}
			const audioInputDevices = devices.filter(
				(device) => device.kind === 'audioinput',
			);
			// On Web: Return Device objects with both ID and label
			return audioInputDevices.map((device) => ({
				id: asDeviceIdentifier(device.deviceId),
				label: device.label,
			}));
		},
		catch: (error) => DeviceStreamError.PermissionDenied({ cause: error }),
	});
}

/**
 * Get a media stream for a specific device identifier
 * @param deviceIdentifier - The device identifier
 *   - On Web: This is the deviceId (unique identifier)
 *   - On Desktop: This is the device name
 */
async function getStreamForDeviceIdentifier(
	deviceIdentifier: DeviceIdentifier,
) {
	const hasPermission = await hasExistingAudioPermission();
	if (!hasPermission) {
		// extension.openWhisperingTab({});
	}
	return tryAsync({
		try: async () => {
			// On Web: deviceIdentifier IS the deviceId, use it directly
			const stream = await navigator.mediaDevices.getUserMedia({
				audio: {
					...WHISPER_RECOMMENDED_MEDIA_TRACK_CONSTRAINTS,
					deviceId: { exact: deviceIdentifier },
				},
			});
			return stream;
		},
		catch: (error) =>
			DeviceStreamError.DeviceConnectionFailed({
				deviceId: deviceIdentifier,
				cause: error,
			}),
	});
}

export async function getRecordingStream({
	selectedDeviceId,
	sendStatus,
}: {
	selectedDeviceId: DeviceIdentifier | null;
	sendStatus: UpdateStatusMessageFn;
}): Promise<
	Result<
		{ stream: MediaStream; deviceOutcome: DeviceAcquisitionOutcome },
		DeviceStreamError
	>
> {
	// Try preferred device first if specified
	if (!selectedDeviceId) {
		// No device selected
		sendStatus({
			title: '🔍 Cihaz seçilmemiş',
			description: 'Uygun mikrofon aranıyor...',
		});
	} else {
		sendStatus({
			title: '🎯 Cihaza bağlanılıyor',
			description: 'Mikrofon izni bekleniyor...',
		});

		const { data: preferredStream, error: getPreferredStreamError } =
			await getStreamForDeviceIdentifier(selectedDeviceId);

		if (!getPreferredStreamError) {
			return Ok({
				stream: preferredStream,
				deviceOutcome: { outcome: 'success', deviceId: selectedDeviceId },
			});
		}

		// We reach here if the preferred device failed, so we'll fall back to the first available device
		sendStatus({
			title: '⚠️ Yeni mikrofon aranıyor',
			description: 'Bu mikrofon çalışmıyor. Başka biri deneniyor...',
		});
	}

	// Try to get any available device as fallback
	const getFirstAvailableStream = async (): Promise<
		Result<
			{ stream: MediaStream; deviceId: DeviceIdentifier },
			DeviceStreamError
		>
	> => {
		const { data: devices, error: enumerateDevicesError } =
			await enumerateDevices();
		if (enumerateDevicesError) return DeviceStreamError.EnumerationFailed();

		for (const device of devices) {
			const { data: stream, error } = await getStreamForDeviceIdentifier(
				device.id,
			);
			if (!error) {
				return Ok({ stream, deviceId: device.id });
			}
		}

		return DeviceStreamError.NoDevicesFound();
	};

	// Get fallback stream
	const { data: fallbackStreamData, error: getFallbackStreamError } =
		await getFirstAvailableStream();
	if (getFallbackStreamError) {
		return selectedDeviceId
			? DeviceStreamError.PreferredDeviceUnavailable()
			: DeviceStreamError.NoDevicesFound();
	}

	// Return the stream with appropriate device outcome
	if (!selectedDeviceId) {
		return Ok({
			stream: fallbackStreamData.stream,
			deviceOutcome: {
				outcome: 'fallback',
				reason: 'no-device-selected',
				deviceId: fallbackStreamData.deviceId,
			},
		});
	}
	return Ok({
		stream: fallbackStreamData.stream,
		deviceOutcome: {
			outcome: 'fallback',
			reason: 'preferred-device-unavailable',
			deviceId: fallbackStreamData.deviceId,
		},
	});
}

export function cleanupRecordingStream(stream: MediaStream) {
	for (const track of stream.getTracks()) {
		track.stop();
	}
}
