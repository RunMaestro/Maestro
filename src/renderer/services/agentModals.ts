/**
 * Agent modals, renderer side: send the user's answer, bring a waiting modal
 * back, and answer `maestro-cli modal inspect`.
 */

import type {
	AgentModalRecord,
	AgentModalResponse,
	AgentModalSnapshot,
} from '../../shared/agentModal';
import { getConcertoDesignerFrameSnapshot } from '../components/Concerto/concertoDesignerBridge';
import { selectWaitingAgentModals, useAgentModalStore } from '../stores/agentModalStore';
import { notifyCenterFlash } from '../stores/centerFlashStore';
import { notifyToast } from '../stores/notificationStore';
import { selectSessionById, useSessionStore } from '../stores/sessionStore';
import { ipcErrorMessage } from '../utils/ipcErrorMessage';
import { enqueuePromptForTab } from './queuedPrompt';

/** Marks a modal's card, so `inspect` can find it. */
export const AGENT_MODAL_ID_ATTRIBUTE = 'data-agent-modal-id';

/** Longest `inspect` waits for the card's entrance to finish. */
const ENTRANCE_SETTLE_MS = 800;

function reportFailure(message: string): void {
	notifyToast({
		color: 'red',
		title: 'Your answer was not sent',
		message,
		dismissible: true,
		showWhenToastsOff: true,
	});
}

/**
 * Send what the user did. Main closes the modal in every window, so on success
 * there is nothing left to do here except hand the answer to the agent's tab
 * when no CLI was waiting for it. False leaves the modal up.
 */
export async function respondToAgentModal(
	modal: AgentModalRecord,
	response: AgentModalResponse
): Promise<boolean> {
	let result;
	try {
		result = await window.maestro.agentModals.respond(modal.id, response);
	} catch (error) {
		reportFailure(ipcErrorMessage(error));
		return false;
	}
	if (!result.success) {
		reportFailure(result.error ?? 'Maestro refused the answer');
		return false;
	}
	if (result.deliver) {
		const { agentId, tabId, message } = result.deliver;
		// The queue falls back to another tab when this one is gone. An answer
		// belongs to the conversation that asked, so it is kept back instead.
		const tabExists = selectSessionById(agentId)(useSessionStore.getState())?.aiTabs.some(
			(tab) => tab.id === tabId
		);
		const queued =
			tabExists &&
			enqueuePromptForTab({
				sessionId: agentId,
				tabId,
				text: message,
				planMentions: false,
				automated: true,
			});
		if (!queued) {
			reportFailure(
				`The tab that asked is closed. The agent can still read it: maestro-cli modal result ${modal.id}`
			);
		}
	}
	return true;
}

/**
 * Bring up the oldest waiting modal: the palette entry, the menu item, the
 * hotkey, and `maestro-cli open agent-modals`. Returns why nothing came up.
 */
export function openWaitingAgentModal(): string | null {
	const state = useAgentModalStore.getState();
	if (state.activeId !== null) return 'An agent modal is already on screen';
	const [next] = selectWaitingAgentModals(state);
	if (!next) {
		const message = 'No agent modals are waiting';
		notifyCenterFlash({ message });
		return message;
	}
	state.show(next.id);
	return null;
}

/** Where a modal is drawn in this window, once it has settled. Null when it is not on screen. */
export async function snapshotAgentModal(id: string): Promise<AgentModalSnapshot | null> {
	const { activeId, modals } = useAgentModalStore.getState();
	const modal = modals.find((entry) => entry.id === id);
	const card = document.querySelector(`[${AGENT_MODAL_ID_ATTRIBUTE}="${CSS.escape(id)}"]`);
	if (activeId !== id || !modal || !card) return null;
	const frame =
		modal.mode === 'html' ? await getConcertoDesignerFrameSnapshot('agent-modal', id) : null;
	await new Promise((resolve) => setTimeout(resolve, ENTRANCE_SETTLE_MS));
	const { x, y, width, height } = card.getBoundingClientRect();
	if (width <= 0 || height <= 0) return null;
	return {
		rect: { x, y, width, height },
		viewport: { width: Math.round(width), height: Math.round(height) },
		logs: frame?.logs ?? [],
	};
}
