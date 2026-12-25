import { useEffect, useRef } from 'react';
import { useHasOpenModal } from '../../contexts/LayerStackContext';
import { useWindowContextOptional } from '../../contexts/WindowContext';
import { jumpToAgent } from '../../services/agentNavigation';
import { notifyToast, useNotificationStore } from '../../stores/notificationStore';
import { usePermissionRequestStore } from '../../stores/permissionRequestStore';
import { useSessionStore } from '../../stores/sessionStore';
import { useStudioBarSpeaks } from '../../hooks/ui/useStudioBarSpeaks';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { revealHiddenCharacters } from '../../../shared/stringUtils';
import { describeAction, threadOfRequest } from './describeRequest';

/**
 * Studio: say that a thread waits for an answer when nothing on screen shows it: not its own
 * thread, and not the open Left Bar, whose first group names it. The system notification, sound
 * and history entry go out once either way. A popup stays until it is answered or shown elsewhere,
 * and opens the thread on a click. With a dialog in the way, the click shows the request over it
 * (`onOpenDialog`).
 */
export function StudioRequestNotices({
	onOpenDialog,
}: {
	onOpenDialog: (requestId: string) => void;
}) {
	const queue = usePermissionRequestStore((s) => s.queue);
	const inlineNow = usePermissionRequestStore((s) => s.inline);
	const covered = useHasOpenModal();
	const inBar = useStudioBarSpeaks();
	const ownsSession = useWindowContextOptional()?.ownsSession;
	const coveredRef = useRef(covered);
	coveredRef.current = covered;
	/** Request id to the toast that announced it, kept while the request is open. */
	const announced = useRef(new Map<string, string | null>());

	useEffect(() => {
		// Read now, not as rendered: a card that shows the request says so in this same commit.
		const { inline } = usePermissionRequestStore.getState();
		const open = new Set(queue.map((request) => request.requestId));
		const { removeToast } = useNotificationStore.getState();
		for (const [requestId, toastId] of announced.current) {
			const settled = !open.has(requestId);
			if (toastId && (settled || ((inline.has(requestId) || inBar) && !covered))) {
				removeToast(toastId);
				announced.current.set(requestId, null);
			}
			if (settled) announced.current.delete(requestId);
		}
		for (const request of queue) {
			const { requestId } = request;
			const again = announced.current.has(requestId);
			if (inline.has(requestId) && !covered) continue;
			// Already up, dismissed by the person, or named by the bar.
			if (again && (announced.current.get(requestId) || (inBar && !covered))) continue;
			const thread = threadOfRequest(request, useSessionStore.getState().sessions);
			if (!thread || (ownsSession && !ownsSession(thread.session.id))) continue;
			const agentName = getAgentDisplayName(thread.session.toolType);
			const question = request.kind === 'question' && request.questions?.[0]?.question;
			const toastId = notifyToast({
				type: 'warning',
				title: `${thread.session.name} needs you`,
				message: question
					? `${agentName} asks: ${question}`
					: `${agentName} wants to use ${request.toolName}: ${revealHiddenCharacters(describeAction(request)).text}`,
				sessionId: thread.session.id,
				tabId: thread.tab.id,
				dismissible: true,
				showWhenToastsOff: true,
				skipHistory: again,
				skipOsNotification: again,
				skipCustomNotification: again,
				onClick: () => {
					if (coveredRef.current) {
						onOpenDialog(requestId);
						return;
					}
					usePermissionRequestStore.setState({ focusRequestId: requestId });
					jumpToAgent(thread.session.id, { tabId: thread.tab.id, stayInTiledGroup: true });
				},
			});
			const named = inBar && !covered;
			if (named) removeToast(toastId);
			announced.current.set(requestId, named ? null : toastId);
		}
	}, [queue, inlineNow, covered, inBar, ownsSession, onOpenDialog]);

	return null;
}
