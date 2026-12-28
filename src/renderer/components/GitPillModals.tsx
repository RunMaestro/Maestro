/**
 * GitPillModals - host for the modals launched from the header git pill menu.
 *
 * Mounted once from AppStandaloneModals. It subscribes to just its own modal
 * IDs so unrelated modal traffic doesn't re-render it, and it keeps the pill's
 * launch path free of prop drilling through MainPanel.
 */

import { memo } from 'react';
import { GitCommandRunnerModal } from './GitCommandRunnerModal';
import { BranchSwitcherModal } from './BranchSwitcherModal';
import { CheckpointsModal } from './CheckpointsModal';
import { useModalStore, selectModalData, selectModalOpen } from '../stores/modalStore';
import { gitRunKey } from '../stores/gitCommandRunStore';
import type { Theme } from '../types';

export interface GitPillModalsProps {
	theme: Theme;
}

export const GitPillModals = memo(function GitPillModals({ theme }: GitPillModalsProps) {
	const runnerOpen = useModalStore(selectModalOpen('gitCommandRunner'));
	const runnerData = useModalStore(selectModalData('gitCommandRunner'));
	const switcherOpen = useModalStore(selectModalOpen('branchSwitcher'));
	const switcherData = useModalStore(selectModalData('branchSwitcher'));
	const checkpointsOpen = useModalStore(selectModalOpen('checkpoints'));
	const checkpointsData = useModalStore(selectModalData('checkpoints'));
	const closeModal = useModalStore((s) => s.closeModal);

	return (
		<>
			{runnerOpen && runnerData && (
				<GitCommandRunnerModal
					theme={theme}
					// Remount per operation+repo. Within one key the console attaches
					// to whatever run gitCommandRunStore already has, so a reopened
					// push shows its transcript rather than starting a second push.
					key={gitRunKey(runnerData)}
					data={runnerData}
					onClose={() => closeModal('gitCommandRunner')}
				/>
			)}

			{switcherOpen && switcherData && (
				<BranchSwitcherModal
					theme={theme}
					data={switcherData}
					onClose={() => closeModal('branchSwitcher')}
				/>
			)}

			{checkpointsOpen && checkpointsData && (
				<CheckpointsModal
					theme={theme}
					// Remount per working tree, so one agent's list, name and errors are
					// never shown for another.
					key={JSON.stringify([
						checkpointsData.sshRemoteId,
						checkpointsData.remoteCwd,
						checkpointsData.cwd,
					])}
					data={checkpointsData}
					onClose={() => closeModal('checkpoints')}
				/>
			)}
		</>
	);
});

export default GitPillModals;
