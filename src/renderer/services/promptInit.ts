/**
 * Centralized prompt initialization for renderer process
 *
 * Loads all prompts via IPC once at app startup. Call this early in App.tsx
 * before any components that need prompts are rendered.
 *
 * Also provides refreshRendererPrompts() for the Settings UI to call
 * after save/reset, so edits take effect immediately without restart.
 */

import { captureException } from '../utils/sentry';
import { loadPromptIds } from './promptCache';

// Loaders with side-effectful bindings or migration logic (or owned separately)
import { loadSettingsStorePrompts } from '../stores/settingsStore';
import { loadInputProcessingPrompts } from '../hooks/input/useInputProcessing';
import { loadWizardHandlersPrompts } from '../hooks/wizard/useWizardHandlers';
import { loadBatchUtilsPrompts } from '../hooks/batch/batchUtils';

const CENTRAL_PROMPT_IDS = [
	'autorun-synopsis',
	'context-grooming',
	'context-transfer',
	'context-summarize',
	'cross-agent-consult-pending',
	'cross-agent-consult-reply',
	'cross-agent-consult-first',
	'cross-agent-handoff-pending',
	'wizard-inline-iterate',
	'wizard-inline-new',
	'wizard-document-generation',
	'wizard-inline-iterate-generation',
	'wizard-system',
	'wizard-system-continuation',
] as const;

let initialized = false;
let initPromise: Promise<void> | null = null;

async function loadAll(force = false): Promise<void> {
	const outcomes = await Promise.allSettled([
		loadPromptIds(CENTRAL_PROMPT_IDS, force),
		loadSettingsStorePrompts(force),
		loadInputProcessingPrompts(force),
		loadWizardHandlersPrompts(force),
		loadBatchUtilsPrompts(force),
	]);
	const firstFailure = outcomes.find(
		(outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected'
	);
	if (firstFailure) {
		throw firstFailure.reason;
	}
}

/**
 * Milliseconds to wait for the preload bridge (`window.maestro`) before giving
 * up. The bridge is typed as always present, but a renderer can run before it
 * is injected; a short poll closes that race without stalling the gated app
 * render when the bridge is genuinely absent (e.g. a window with no preload).
 * Normal startups find the bridge on the first check and never wait.
 */
const PROMPT_BRIDGE_WAIT_MS = 1000;
const PROMPT_BRIDGE_POLL_MS = 50;

/**
 * Resolve once the prompts bridge is available, or after PROMPT_BRIDGE_WAIT_MS.
 * Returns whether the bridge became ready.
 */
function waitForPromptBridge(): Promise<boolean> {
	if (window.maestro?.prompts !== undefined) return Promise.resolve(true);
	return new Promise<boolean>((resolve) => {
		const deadline = Date.now() + PROMPT_BRIDGE_WAIT_MS;
		const timer = setInterval(() => {
			if (window.maestro?.prompts !== undefined) {
				clearInterval(timer);
				resolve(true);
			} else if (Date.now() >= deadline) {
				clearInterval(timer);
				resolve(false);
			}
		}, PROMPT_BRIDGE_POLL_MS);
	});
}

/**
 * Initialize all renderer prompts. Safe to call multiple times (idempotent).
 * Must complete before the app renders components that use prompts.
 */
export async function initializeRendererPrompts(): Promise<void> {
	// If already initialized, return immediately
	if (initialized) return;

	// If initialization is in progress, wait for it
	if (initPromise) return initPromise;

	// Start initialization
	initPromise = (async () => {
		try {
			// The preload bridge (`window.maestro`) is typed as always present,
			// but the renderer can run before it is injected, or in a window
			// without a preload. Treat that as expected and recoverable: skip
			// prompt loading so the app still renders (features degrade) and
			// leave `initialized` false so a later call retries once the bridge
			// exists. Previously this surfaced as an opaque "reading 'prompts'"
			// TypeError reported to Sentry on every bridge-less startup
			// (MAESTRO-W6).
			if (!(await waitForPromptBridge())) {
				initPromise = null;
				return;
			}
			await loadAll();
			initialized = true;
		} catch (error) {
			// Clear the promise so a subsequent call can retry instead of
			// returning the same rejected promise forever
			initPromise = null;
			captureException(error instanceof Error ? error : new Error(String(error)), {
				extra: { context: 'initializeRendererPrompts' },
			});
			throw error;
		}
	})();

	return initPromise;
}

/**
 * Refresh all renderer prompt caches. Call after saving or resetting
 * a prompt via the Settings UI so the new content takes effect
 * immediately in all renderer consumers.
 */
export async function refreshRendererPrompts(): Promise<void> {
	await loadAll(true);
}

/**
 * Check if renderer prompts have been initialized.
 */
export function areRendererPromptsInitialized(): boolean {
	return initialized;
}
