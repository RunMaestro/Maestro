/**
 * Open one of the app's registered UI surfaces by id (see
 * `shared/uiSurfaces.ts`). This is the renderer end of `maestro-cli open`,
 * and the single place that knows how a surface id becomes a modal-store call.
 *
 * Everything routes through `useModalStore`, so a surface opened from the
 * CLI lands in exactly the state a hotkey or command-palette entry would
 * produce - including the modal layer stack and Escape handling.
 */

import { useHostedAgentSettingsStore } from '../stores/hostedAgentSettingsStore';
import { openRandomDidYouKnowTip } from '../services/didYouKnow';
import { openLastAutoRunProgramme } from '../services/autoRunProgramme';
import type { CueModalData, ModalId } from '../stores/modalStore';
import { useModalStore } from '../stores/modalStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useUIStore } from '../stores/uiStore';
import { useFeedbackDraftStore } from '../stores/feedbackDraftStore';
import { useThroughputGaugeStore } from '../stores/throughputGaugeStore';
import { useCrewStore, type CrewModalTab } from '../stores/crewStore';
import { useOmpWorkbenchStore } from '../stores/ompWorkbenchStore';
import { notifyToast, useNotificationStore } from '../stores/notificationStore';
import { resolveUiSurface, resolveUiSurfaceTab, uiSurfaceRefusal } from '../../shared/uiSurfaces';
import { isWebDesktop } from './runtimeContext';
import { openLayerIds } from '../services/layerPresence';
import {
	isUsageDashboardTabAvailable,
	loadUsageDashboardTabData,
} from '../components/UsageDashboard/availableTabs';
import { isPromptLinksEnabled, openPromptLinks } from '../services/promptLinks';
import { getGitShortcutActions } from '../services/gitShortcutActions';
import type { SettingsTab, UsageDashboardViewMode } from '../types';

export interface OpenUiSurfaceResult {
	ok: boolean;
	/** Why the open was refused. Present only when `ok` is false. */
	error?: string;
}

/**
 * Open `surfaceId`, optionally deep-linking to `tabId`.
 *
 * Refuses when the surface (or the requested tab) is behind an Encore Feature
 * the user has turned off. The refusal goes back to the caller only - no toast:
 * a disabled feature has no footprint, and a toast naming it would advertise it
 * to the person who switched it off. Silently enabling the feature would change
 * a setting the user never touched. (`maestro-cli open` gets the same refusal
 * from the main process, which checks before the renderer is asked.)
 */
export function openUiSurface(
	surfaceId: string,
	tabId?: string,
	params?: Record<string, string>
): OpenUiSurfaceResult {
	const surface = resolveUiSurface(surfaceId);
	if (!surface) return { ok: false, error: `Unknown surface "${surfaceId}"` };

	const tab = tabId ? resolveUiSurfaceTab(surface, tabId) : null;
	if (tabId && !tab) return { ok: false, error: `Unknown tab "${tabId}" for ${surface.label}` };

	const refusal = uiSurfaceRefusal(surface, tab, useSettingsStore.getState().encoreFeatures);
	if (refusal) return { ok: false, error: refusal };

	const { openModal } = useModalStore.getState();

	switch (surface.id) {
		case 'did-you-know':
			openRandomDidYouKnowTip();
			return { ok: true };
		case 'auto-run-programme':
			// The modal needs a run; the service finds the newest one, or says
			// there is none.
			void openLastAutoRunProgramme();
			return { ok: true };
		case 'notification-center': {
			// Switched off, there is no inbox to open. Say so rather than opening
			// nothing, and never flip the setting on the user's behalf.
			if (!useSettingsStore.getState().notificationCenterEnabled) {
				const message =
					'The notification center is off. Turn it on in Settings → Notifications → Notification center.';
				notifyToast({ color: 'yellow', title: 'Notification Center is off', message });
				return { ok: false, error: message };
			}
			useNotificationStore.getState().setNotificationCenterOpen(true);
			return { ok: true };
		}
		case 'settings':
			openModal('settings', { tab: tab ? (tab.id as SettingsTab) : undefined });
			return { ok: true };
		case 'crew': {
			const crewStore = useCrewStore.getState();
			const rawPersona = params?.persona;
			const persona =
				typeof rawPersona === 'string' && rawPersona.trim().length > 0
					? rawPersona.trim().toLowerCase()
					: undefined;
			const targetTab: CrewModalTab | null = tab
				? (tab.id as CrewModalTab)
				: persona
					? 'roster'
					: null;
			if (targetTab) {
				crewStore.setActiveTab(targetTab);
			}
			if (persona) {
				// CodeRabbit I33: explicit local persona deep-link clears hosted-peer mode
				// before loading the local dossier (preserve peer selection when no persona is given).
				if (crewStore.selectedPeerId !== null) {
					void crewStore.selectFederationPeer(null);
				}
				// CodeRabbit I34: update selectedPersonaId and dossierModalPersonaId atomically
				// and trigger a single loadDossier() fetch so opening over a non-roster tab
				// (e.g. `--tab stage --persona rainmaker`) never launches two competing fetches.
				const openFloatingDossier = Boolean(targetTab && targetTab !== 'roster');
				useCrewStore.setState({
					selectedPersonaId: persona,
					dossierModalPersonaId: openFloatingDossier ? persona : null,
				});
				void useCrewStore.getState().loadDossier(persona);
			}
			openModal('crewHq');
			return { ok: true };
		}
		case 'cue':
			if (tab)
				openModal('cueModal', { initialTab: tab.id as NonNullable<CueModalData['initialTab']> });
			else openModal('cueModal');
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
			openModal('usageDashboard');
			return { ok: true };
		case 'quick-chat': {
			// A separate window owned by the main process, and only the Electron
			// app has one: the web-desktop bridge exposes no Quick Chat window.
			const quickChat = isWebDesktop() ? undefined : window.maestro?.quickChat;
			if (!quickChat)
				return { ok: false, error: 'Quick Chat is only available in the desktop app' };
			void quickChat.window('show');
			return { ok: true };
		}
		case 'throughput-gauge':
			// A floating card, not a modal: show it through its own store. Showing
			// never moves focus, so the user keeps typing where they were.
			useThroughputGaugeStore.getState().show();
			return { ok: true };
		case 'omp-background-jobs':
			useOmpWorkbenchStore.getState().setBgJobsOpen(true);
			return { ok: true };
		case 'omp-stack-switcher':
			useOmpWorkbenchStore.getState().setStackPopoverOpen(true);
			return { ok: true };
		case 'omp-session-tree':
			useOmpWorkbenchStore.getState().setTreeModalOpen(true);
			return { ok: true };
		case 'omp-scratchpad-launcher':
			useOmpWorkbenchStore.getState().setScratchpadLauncherOpen(true);
			return { ok: true };
		case 'federation-conflicts':
			// Not a modalStore modal: the conflicts live with the settings sync's own store.
			useHostedAgentSettingsStore.getState().setConflictsOpen(true);
			return { ok: true };
		case 'prompt-links':
			// Desktop only: the bridge refuses every promptLinks:* channel.
			if (!isPromptLinksEnabled()) {
				return { ok: false, error: 'Prompt Links is available only in the desktop app' };
			}
			// Same entry point as the hotkey: the create form starts on the active agent.
			openPromptLinks();
			return { ok: true };
		case 'checkpoints': {
			// The modal needs the agent's repo paths, so it opens through the same
			// action the branch pill and the hotkey fire, for the active agent.
			const git = getGitShortcutActions();
			if (!git?.isGitRepo) {
				return { ok: false, error: 'Checkpoints need an active agent in a git repository' };
			}
			git.viewCheckpoints();
			return { ok: true };
		}
		case 'quick-actions':
			openModal('quickAction', { initialMode: 'main' });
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
	tabId?: string,
	params?: Record<string, string>
): Promise<OpenUiSurfaceResult> {
	const surface = resolveUiSurface(surfaceId);
	const before = openLayerIds() ?? [];
	const wasMarkedOpen = !!surface && isSurfaceMarkedOpen(surface.modal);

	if (surface?.id === 'usage-dashboard' && tabId) {
		const tab = resolveUiSurfaceTab(surface, tabId);
		if (tab) await loadUsageDashboardTabData(tab.id as UsageDashboardViewMode);
	}

	const result = openUiSurface(surfaceId, tabId, params);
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
