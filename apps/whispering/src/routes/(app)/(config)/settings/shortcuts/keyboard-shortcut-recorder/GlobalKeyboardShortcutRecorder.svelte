<script lang="ts">
	import type { Command } from '$lib/commands';
	import type { KeyboardEventSupportedKey } from '$lib/constants/keyboard';
	import { rpc } from '$lib/query';
	import { desktopRpc } from '$lib/query/desktop';
	import {
		type Accelerator,
		pressedKeysToTauriAccelerator,
	} from '$lib/services/desktop/global-shortcut-manager';
	import { deviceConfig } from '$lib/state/device-config.svelte';
	import { type PressedKeys } from '$lib/utils/createPressedKeys.svelte';
	import { createKeyRecorder } from './create-key-recorder.svelte';
	import KeyboardShortcutRecorder from './KeyboardShortcutRecorder.svelte';

	const {
		command,
		placeholder,
		autoFocus = true,
		pressedKeys,
	}: {
		command: Command;
		placeholder?: string;
		autoFocus?: boolean;
		pressedKeys: PressedKeys;
	} = $props();

	const shortcutValue = $derived(
		deviceConfig.get(`shortcuts.global.${command.id}`),
	);

	const keyRecorder = createKeyRecorder({
		pressedKeys,
		onRegister: async (keyCombination: KeyboardEventSupportedKey[]) => {
			if (shortcutValue) {
				const { error: unregisterError } =
					await desktopRpc.globalShortcuts.unregisterCommand({
						accelerator: shortcutValue as Accelerator,
					});

				if (unregisterError) {
					rpc.notify.error({
						title: 'Kısayol kaldırılamadı',
						description:
							'Genel kısayol kaldırılamadı. Başka bir uygulama kullanıyor olabilir.',
						action: { type: 'more-details', error: unregisterError },
					});
				}
			}

			const { data: accelerator, error: acceleratorError } =
				pressedKeysToTauriAccelerator(keyCombination);

			if (acceleratorError) {
				rpc.notify.error({
					title: 'Geçersiz kısayol',
					description: `"${keyCombination.join('+')}" geçerli bir kısayol değil. Başka tuşlar deneyin.`,
					action: { type: 'more-details', error: acceleratorError },
				});
				return;
			}

			const { error: registerError } =
				await desktopRpc.globalShortcuts.registerCommand({
					command,
					accelerator,
				});

			if (registerError) {
				switch (registerError.name) {
					case 'InvalidFormat':
					case 'NoKeyCode':
					case 'MultipleKeyCodes':
					case 'GeneratedInvalid':
						rpc.notify.error({
							title: 'Geçersiz kısayol',
							description: `"${keyCombination.join('+')}" geçerli bir kısayol değil. Başka tuşlar deneyin.`,
							action: { type: 'more-details', error: registerError },
						});
						break;
					default:
						rpc.notify.error({
							title: 'Kısayol ayarlanamadı',
							description:
								'Genel kısayol ayarlanamadı. Başka bir uygulama kullanıyor olabilir.',
							action: { type: 'more-details', error: registerError },
						});
						break;
				}
				return;
			}

			deviceConfig.set(`shortcuts.global.${command.id}`, accelerator);

			rpc.notify.success({
				title: `Genel kısayol ayarlandı: ${accelerator}`,
				description: `"${command.title}" için bu kısayola basın`,
			});
		},
		onClear: async () => {
			const { error: unregisterError } =
				await desktopRpc.globalShortcuts.unregisterCommand({
					accelerator: shortcutValue as Accelerator,
				});

			if (unregisterError) {
				rpc.notify.error({
					title: 'Genel kısayol silinemedi',
					description: 'Kısayol silinirken bir sorun çıktı.',
					action: { type: 'more-details', error: unregisterError },
				});
			}

			deviceConfig.set(`shortcuts.global.${command.id}`, null);

			rpc.notify.success({
				title: 'Genel kısayol silindi',
				description: `"${command.title}" için yeni bir kısayol ayarlayabilirsiniz`,
			});
		},
	});
</script>

<KeyboardShortcutRecorder
	title={command.title}
	{placeholder}
	{autoFocus}
	rawKeyCombination={shortcutValue}
	{keyRecorder}
/>
