/**
 * Isolated boundary for Deno's unstable `worker-options` Worker API (`deno: { permissions }`).
 * Both admin Argon2id password verification and sandboxed watcher execution route through here.
 */
export function createZeroPermissionWorker(moduleUrl: string): Worker {
	return new Worker(moduleUrl, {
		type: 'module',
		deno: {
			permissions: {
				read: false,
				write: false,
				net: false,
				env: false,
				run: false,
				ffi: false,
				sys: false,
				import: false,
			},
		},
	});
}
