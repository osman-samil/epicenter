import { QueryClient } from '@tanstack/svelte-query';
import { createQueryFactories } from 'wellcrafted/query';
import { browser } from '$app/environment';

export const queryClient = new QueryClient({
	defaultOptions: {
		// Most of these never leave the computer (recording, clipboard,
		// notices), and the ones that do report a lost connection themselves.
		// By default all of them would wait until the network is back.
		queries: {
			enabled: browser,
			networkMode: 'always',
		},
		mutations: {
			networkMode: 'always',
		},
	},
});

export const { defineQuery, defineMutation } =
	createQueryFactories(queryClient);
