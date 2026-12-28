/**
 * Store Utilities
 *
 * Helper functions for store operations including:
 * - Sync path resolution
 * - Early settings access (before app.ready)
 * - SSH remote configuration lookup
 */

import { isWindows, isLinux } from '../../shared/platformDetection';

import Store from 'electron-store';
import fsSync from 'fs';

import { parseJsonWithBom } from '../../shared/jsonUtils';
import { isValidSyncPath } from '../../shared/syncPath';
import type { BootstrapSettings } from './types';

// Re-export getDefaultShell from defaults for backward compatibility
export { getDefaultShell } from './defaults';

// ============================================================================
// Sync Path Utilities
// ============================================================================

/**
 * Get the custom sync path from the bootstrap store.
 * Creates the directory if it doesn't exist.
 * Returns undefined if no custom path is configured, validation fails, or creation fails.
 */
export function getCustomSyncPath(bootstrapStore: Store<BootstrapSettings>): string | undefined {
	const customPath = bootstrapStore.get('customSyncPath');

	if (customPath) {
		// Validate the path before using it
		if (!isValidSyncPath(customPath)) {
			return undefined;
		}

		// Ensure the directory exists
		if (!fsSync.existsSync(customPath)) {
			try {
				fsSync.mkdirSync(customPath, { recursive: true });
			} catch {
				// If we can't create the directory, fall back to default
				console.error(`Failed to create custom sync path: ${customPath}, using default`);
				return undefined;
			}
		}
		return customPath;
	}

	return undefined;
}

// ============================================================================
// WSL Detection (early, before app.ready)
// ============================================================================

/**
 * Detect if the current environment is WSL (Windows Subsystem for Linux).
 * This is a simplified version for early startup (before app.ready).
 * The full isWsl() from wslDetector.ts can be used after app.ready.
 */
function isWslEnvironment(): boolean {
	if (!isLinux()) {
		return false;
	}

	try {
		if (fsSync.existsSync('/proc/version')) {
			const version = fsSync.readFileSync('/proc/version', 'utf8').toLowerCase();
			return version.includes('microsoft') || version.includes('wsl');
		}
	} catch {
		// Ignore read errors
	}

	return false;
}

// ============================================================================
// Early Settings Access
// ============================================================================

interface EarlySettingsValues {
	crashReportingEnabled?: boolean;
	disableGpuAcceleration?: boolean;
	useNativeTitleBar?: boolean;
	autoHideMenuBar?: boolean;
}

export interface EarlySettingsStoreLike {
	store?: object;
	get: (key: string, defaultValue?: unknown) => unknown;
}

/**
 * Get early settings that need to be read before app.ready.
 * Used for crash reporting and GPU acceleration settings.
 *
 * When the main `settingsStore` has already been initialized, pass it as
 * `existingStore` so we reuse its cached read instead of constructing a
 * duplicate `new Store({ name: 'maestro-settings' })` and re-reading disk.
 *
 * Note: In WSL environments, GPU acceleration is disabled by default due to
 * frequent GPU process crashes (EGL_EXT_create_context_robustness issues).
 * Users can still manually enable it if their WSL setup supports it.
 */
export function getEarlySettings(
	syncPath: string,
	existingStore?: EarlySettingsStoreLike
): {
	crashReportingEnabled: boolean;
	disableGpuAcceleration: boolean;
	useNativeTitleBar: boolean;
	autoHideMenuBar: boolean;
} {
	const earlyStore: EarlySettingsStoreLike =
		existingStore ??
		new Store<{
			crashReportingEnabled: boolean;
			disableGpuAcceleration: boolean;
			useNativeTitleBar: boolean;
			autoHideMenuBar: boolean;
		}>({
			name: 'maestro-settings',
			cwd: syncPath,
			deserialize: parseJsonWithBom,
		});

	// Read the full store object ONCE instead of calling earlyStore.get() four
	// separate times (uncached conf re-reads and JSON.parses the file per .get()).
	// Fall back to .get() when a unit-test mock omits the .store getter.
	const rawObj = earlyStore.store;
	const hasRaw = rawObj !== undefined && rawObj !== null && typeof rawObj === 'object';
	const raw = hasRaw ? (rawObj as EarlySettingsValues) : undefined;
	const explicitGpuSetting = (
		raw ? raw.disableGpuAcceleration : earlyStore.get('disableGpuAcceleration')
	) as boolean | undefined;

	// In WSL, default to disabling GPU acceleration due to common EGL/GPU issues
	// unless the user has explicitly set a preference
	const isWsl = isWslEnvironment();
	const defaultDisableGpu = isWsl ? true : false;

	return {
		crashReportingEnabled: raw
			? (raw.crashReportingEnabled ?? true)
			: (earlyStore.get('crashReportingEnabled', true) as boolean),
		disableGpuAcceleration: explicitGpuSetting ?? defaultDisableGpu,
		useNativeTitleBar: raw
			? (raw.useNativeTitleBar ?? isWindows())
			: (earlyStore.get('useNativeTitleBar', isWindows()) as boolean),
		autoHideMenuBar: raw
			? (raw.autoHideMenuBar ?? false)
			: (earlyStore.get('autoHideMenuBar', false) as boolean),
	};
}

// ============================================================================
