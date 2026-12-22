/**
 * Open one of the app's registered UI surfaces by id (see
 * `shared/uiSurfaces.ts`). This is the renderer end of `maestro-cli open`,
 * and the single place that knows how a surface id becomes a modal-store call.
 *
 * Everything routes through `getModalActions()`, so a surface opened from the
 * CLI lands in exactly the state a hotkey or command-palette entry would
 * produce - including the modal layer stack and Escape handling.
 */

import type { CueModalData, ModalId } from '../stores/modalStore';
import { getModalActions, useModalStore } from '../stores/modalStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useUIStore } from '../stores/uiStore';
import { useFeedbackDraftStore } from '../stores/feedbackDraftStore';
import { notifyToast, useNotificationStore } from '../stores/notificationStore';
import { resolveUiSurface, resolveUiSurfaceTab } from '../../shared/uiSurfaces';
import { openLayerIds } from '../services/layerPresence';
import {
	isUsageDashboardTabAvailable,
	loadUsageDashboardTabData,
} from '../components/UsageDashboard/availableTabs';
import { isPromptLinksEnabled, openPromptLinks } from '../services/promptLinks';
import type { SettingsTab, UsageDashboardViewMode } from '../types';

export interface OpenUiSurfaceResult {
	ok: boolean;
	/** Why the open was refused. Present only when `ok` is false. */
	error?: string;
}

/**
 * Open `surfaceId`, optionally deep-linking to `tabId`.
 *
 * Refuses (with a toast) when the surface is behind an Encore Feature the user
 * has turned off: silently opening nothing would look like the CLI lied, and
 * silently enabling the feature would change a setting the user never touched.
 */
export function openUiSurface(surfaceId: string, tabId?: string): OpenUiSurfaceResult {
	const surface = resolveUiSurface(surfaceId);
	if (!surface) return { ok: false, error: `Unknown surface "${surfaceId}"` };

	const tab = tabId ? resolveUiSurfaceTab(surface, tabId) : null;
	if (tabId && !tab) return { ok: false, error: `Unknown tab "${tabId}" for ${surface.label}` };

	if (surface.encore) {
		const enabled = useSettingsStore.getState().encoreFeatures[surface.encore];
		if (!enabled) {
			const message = `${surface.label} is an Encore Feature and is currently off. Turn it on in Settings → General → Encore Features.`;
			notifyToast({ color: 'yellow', title: `${surface.label} is disabled`, message });
			return { ok: false, error: message };
		}
	}

	const actions = getModalActions();

	switch (surface.id) {
		case 'notification-center':
			useNotificationStore.getState().setNotificationCenterOpen(true);
			return { ok: true };
		case 'settings':
			actions.openSettings(tab ? (tab.id as SettingsTab) : undefined);
			return { ok: true };
		case 'cue':
			if (tab) actions.openCueModalWithTab(tab.id as NonNullable<CueModalData['initialTab']>);
			else actions.setCueModalOpen(true);
			return { ok: true };
		case 'usage-dashboard':
			// The dashboard reads its initial tab from the UI store on mount, so
			// setting it first is the deep-link - no prop threading required.
			if (tab) {
				const mode = tab.id as UsageDashboardViewMode;
				if (!isUsageDashboardTabAvailable(mode)) {
					return { ok: false, error: describeMissingDashboardTab(mode, tab.label) };
				}
				useUIStore.getState().setUsageDashboardViewMode(mode);
			}
			actions.setUsageDashboardOpen(true);
			return { ok: true };
		case 'prompt-links':
			// Desktop only: the bridge refuses every promptLinks:* channel.
			if (!isPromptLinksEnabled()) {
				return { ok: false, error: 'Prompt Links is available only in the desktop app' };
			}
			// Same entry point as the hotkey: the create form starts on the active agent.
			openPromptLinks();
			return { ok: true };
		case 'quick-actions':
			actions.setQuickActionOpen(true, 'main');
			return { ok: true };
		case 'feedback': {
			// Same as the Feedback button: a parked draft is restored, not replaced
			// by a fresh modal that would throw the conversation away.
			const draft = useFeedbackDraftStore.getState();
			if (draft.isMinimized) draft.setMinimized(false);
			else useModalStore.getState().openModal('feedback');
			return { ok: true };
		}
		default:
			// Surfaces with no data payload open generically - one line here beats
			// a switch arm per modal that would drift as the registry grows.
			useModalStore.getState().openModal(surface.modal as ModalId);
			return { ok: true };
	}
}

/** Why the dashboard has no such tab. It would open on Overview instead, without a word. */
function describeMissingDashboardTab(mode: UsageDashboardViewMode, label: string): string {
	if (mode === 'cue') return 'The Cue tab needs Maestro Cue, which is currently off';
	return `The ${label} tab has no plan usage to show yet. Open the Usage Dashboard without a tab to take a reading`;
}

/** How long a surface gets to mount. Most are lazy chunks, so the first open is the slow one. */
const SURFACE_MOUNT_TIMEOUT_MS = 4000;
const SURFACE_MOUNT_POLL_MS = 50;

function isSurfaceMarkedOpen(modal: string): boolean {
	if (modal === 'notificationCenter') {
		return useNotificationStore.getState().notificationCenterOpen;
	}
	return useModalStore.getState().isOpen(modal as ModalId);
}

function setSurfaceClosed(modal: string): void {
	if (modal === 'notificationCenter') {
		useNotificationStore.getState().setNotificationCenterOpen(false);
		return;
	}
	useModalStore.getState().closeModal(modal as ModalId);
}

/**
 * Open a surface and answer only once it has mounted. A store flag is not proof:
 * a surface with nothing to draw (no active agent, a chunk that failed to load)
 * leaves the flag on and the screen unchanged. Every surface registers a layer
 * when it mounts, so a new layer is the evidence.
 */
export async function openUiSurfaceAndConfirm(
	surfaceId: string,
	tabId?: string
): Promise<OpenUiSurfaceResult> {
	const surface = resolveUiSurface(surfaceId);
	const before = openLayerIds() ?? [];
	const wasMarkedOpen = !!surface && isSurfaceMarkedOpen(surface.modal);

	if (surface?.id === 'usage-dashboard' && tabId) {
		const tab = resolveUiSurfaceTab(surface, tabId);
		if (tab) await loadUsageDashboardTabData(tab.id as UsageDashboardViewMode);
	}

	const result = openUiSurface(surfaceId, tabId);
	if (!surface || !result.ok || (wasMarkedOpen && before.length > 0)) return result;

	const deadline = Date.now() + SURFACE_MOUNT_TIMEOUT_MS;
	for (;;) {
		if (openLayerIds()?.some((id) => !before.includes(id))) return result;
		if (Date.now() >= deadline) break;
		await new Promise((resolve) => setTimeout(resolve, SURFACE_MOUNT_POLL_MS));
	}
	// Clear the flag this call set, or the surface would pop up later on its own.
	// One that was set before (a parked Feedback draft) is not ours to clear.
	if (!wasMarkedOpen) setSurfaceClosed(surface.modal);
	return { ok: false, error: `${surface.label} did not appear on screen` };
}
