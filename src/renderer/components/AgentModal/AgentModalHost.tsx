/**
 * Follows the main process's agent modals and shows this window's.
 *
 * A modal comes up by itself, but never over another modal and never while the
 * user is typing or dictating. One that has to wait (or that was opened with
 * `--background`) is announced with a notice, until the user opens it or
 * dismisses the notice. After that, and for a modal set aside, the count in the
 * Left Bar (`AgentModalButton`) is what holds it. Also draws the list of open and recent ones. Mounted once per
 * window in AppShell.
 */

import { useEffect, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { Theme } from '../../types';
import { agentModalNoticeText, type AgentModalRecord } from '../../../shared/agentModal';
import { useHasOpenModal } from '../../contexts/LayerStackContext';
import { snapshotAgentModal } from '../../services/agentModals';
import {
	selectNextAgentModal,
	selectUnseenAgentModals,
	useAgentModalStore,
} from '../../stores/agentModalStore';
import { selectModalOpen, useModalStore } from '../../stores/modalStore';
import { notifyToast, useNotificationStore } from '../../stores/notificationStore';
import { logger } from '../../utils/logger';
import { userInputHold } from '../../utils/userInputActivity';
import { AgentModalList } from './AgentModalList';
import { AgentModalView } from './AgentModalView';
import { useOwnsAgentModal } from './useOwnsAgentModal';

/** How long a modal may wait to come up before a notice says it is there. */
const NOTICE_DELAY_MS = 600;

/** Keep this window's list in step with the main process. */
function useAgentModalSync(): void {
	const [all, setAll] = useState<AgentModalRecord[]>([]);
	const owns = useOwnsAgentModal();
	const setModals = useAgentModalStore((s) => s.setModals);

	useEffect(() => {
		const api = window.maestro?.agentModals;
		if (!api) return;
		let changed = false;
		const unsubscribe = api.onChanged((modals) => {
			changed = true;
			setAll(modals);
		});
		api.list().then(
			(modals) => {
				// A push that landed first is newer than this answer.
				if (!changed) setAll(modals);
			},
			(error) => logger.warn('Agent modals: could not read the open ones', undefined, error)
		);
		const stopSnapshots = api.onRequestSnapshot(snapshotAgentModal);
		return () => {
			unsubscribe();
			stopSnapshots();
		};
	}, []);

	useEffect(() => {
		setModals(all.filter(owns));
	}, [all, owns, setModals]);
}

/** Bring up the next modal when nothing else has the user's attention. */
function useAutoShow(): void {
	const next = useAgentModalStore((s) => selectNextAgentModal(s)?.id);
	const show = useAgentModalStore((s) => s.show);
	const otherModalOpen = useHasOpenModal();
	const [recheck, setRecheck] = useState(0);
	useEffect(() => {
		if (!next || otherModalOpen) return;
		const hold = userInputHold();
		if (!hold) {
			show(next);
			return;
		}
		const timer = setTimeout(() => setRecheck((n) => n + 1), hold.retryInMs);
		return () => clearTimeout(timer);
	}, [next, otherModalOpen, recheck, show]);
}

/** The notice for a modal the user has not seen. Clicking it opens the modal. */
function WaitingNotice({ modal }: { modal: AgentModalRecord }) {
	const { id, title, agentName } = modal;
	const show = useAgentModalStore((s) => s.show);
	const dismissNotice = useAgentModalStore((s) => s.dismissNotice);
	useEffect(() => {
		let toastId: string | undefined;
		const timer = setTimeout(() => {
			toastId = notifyToast({
				color: 'theme',
				title: agentName ? `${agentName} has something to show you` : 'A modal is waiting',
				message: agentModalNoticeText(title),
				dismissible: true,
				showWhenToastsOff: true,
				// The notice dies with the modal, so a stored copy would open nothing.
				skipHistory: true,
				onClick: () => show(id),
			});
		}, NOTICE_DELAY_MS);
		return () => {
			clearTimeout(timer);
			if (!toastId) return;
			const { toasts, removeToast } = useNotificationStore.getState();
			// Already gone means the user dismissed it, so it must not come back.
			if (toasts.some((toast) => toast.id === toastId)) removeToast(toastId);
			else dismissNotice(id);
		};
	}, [id, title, agentName, show, dismissNotice]);
	return null;
}

export function AgentModalHost({ theme }: { theme: Theme }) {
	useAgentModalSync();
	useAutoShow();
	const modals = useAgentModalStore((s) => s.modals);
	const unseen = useAgentModalStore(useShallow(selectUnseenAgentModals));
	const activeId = useAgentModalStore((s) => s.activeId);
	const shownIds = useAgentModalStore((s) => s.shownIds);
	const listOpen = useModalStore(selectModalOpen('agentModals'));
	return (
		<>
			{/* Not over an open modal: the notice would cover its buttons. */}
			{activeId === null && unseen.map((modal) => <WaitingNotice key={modal.id} modal={modal} />)}
			{modals
				.filter((modal) => shownIds.includes(modal.id))
				.map((modal) => (
					<AgentModalView
						key={modal.id}
						theme={theme}
						modal={modal}
						hidden={modal.id !== activeId}
					/>
				))}
			{listOpen && (
				<AgentModalList
					theme={theme}
					onClose={() => useModalStore.getState().closeModal('agentModals')}
				/>
			)}
		</>
	);
}
