// Enable V8 bytecode compile caching before any application module loads so
// subsequent launches skip re-parsing and re-compiling main/shared CJS modules.
// Feature-detected and non-fatal: unsupported/read-only environments boot normally.
try {
	const nodeModule = require('node:module') as {
		enableCompileCache?: () => { status?: number; directory?: string; message?: string };
	};
	const cacheResult = nodeModule.enableCompileCache?.();
	if (process.env.MAESTRO_DEBUG_COMPILE_CACHE === '1' && cacheResult) {
		console.log('[Startup] V8 compile cache:', cacheResult);
	}
} catch {
	// Non-fatal: continue without compile cache
}

// Keep mode selection above every backend import: Lite must not open local stores or runtimes.
if (process.argv.includes('--lite')) {
	void import('./lite')
		.then(({ startLite }) => startLite())
		.catch(async (error: unknown) => {
			const { app, dialog } = await import('electron');
			console.error('Maestro Lite failed to start', error);
			dialog.showErrorBox(
				'Maestro Lite could not start',
				error instanceof Error ? error.message : String(error)
			);
			app.exit(1);
		});
} else {
	void import('./app-lifecycle/startup-data-dir').then(async ({ claimStartupDataDir }) => {
		const { claim, userDataDir } = claimStartupDataDir();
		if (claim.outcome !== 'blocked') {
			await import('./index');
			return;
		}
		// A headless host has the data directory: ask it to hand over before any store is opened.
		const { runHostTakeover } = await import('./host-takeover');
		await runHostTakeover(userDataDir, claim.holder);
	});
}

export {};
