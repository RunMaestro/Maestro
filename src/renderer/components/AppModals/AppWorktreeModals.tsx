import { lazy, memo, useEffect, useState } from 'react';
import { LazyBoundary } from '../LazyBoundary';
import type { Theme, Session, SessionWorktreeConfig } from '../../types';
import type { PRDetails } from '../CreatePRModal';
import { gitService } from '../../services/git';
import { useModalStore } from '../../stores/modalStore';
import { useSessionStore } from '../../stores/sessionStore';
import { resolveGitCwd, resolveGitSshRemoteId } from '../../hooks/git/useGitAgentActions';
import { usePRCreationNotifier } from '../../hooks/git/usePRCreationNotifier';
import { prRunKey } from '../../stores/prCreationStore';

// Lazy-loaded Worktree Modal Components (never open at cold start)
const WorktreeConfigModal = lazy(() =>
	import('../WorktreeConfigModal').then((m) => ({ default: m.WorktreeConfigModal }))
);
const CreateWorktreeModal = lazy(() =>
	import('../CreateWorktreeModal').then((m) => ({ default: m.CreateWorktreeModal }))
);
const CreatePRModal = lazy(() =>
	import('../CreatePRModal').then((m) => ({ default: m.CreatePRModal }))
);
const DeleteWorktreeModal = lazy(() =>
	import('../DeleteWorktreeModal').then((m) => ({ default: m.DeleteWorktreeModal }))
);

/**
 * Props for the AppWorktreeModals component
 */
export interface AppWorktreeModalsProps {
	theme: Theme;
	activeSession: Session | null;

	// WorktreeConfigModal
	worktreeConfigModalOpen: boolean;
	onCloseWorktreeConfigModal: () => void;
	onSaveWorktreeConfig: (config: SessionWorktreeConfig) => void;
	onCreateWorktreeFromConfig: (branchName: string, basePath: string) => void;
	onDisableWorktreeConfig: () => void;

	// CreateWorktreeModal
	createWorktreeModalOpen: boolean;
	createWorktreeSession: Session | null;
	onCloseCreateWorktreeModal: () => void;
	onCreateWorktree: (branchName: string, baseBranch?: string) => Promise<void>;

	// CreatePRModal
	createPRModalOpen: boolean;
	createPRSession: Session | null;
	/** Live branch supplied by the opener, for agents without a `worktreeBranch`. */
	createPRSourceBranch?: string;
	onCloseCreatePRModal: () => void;
	onPRCreated: (prDetails: PRDetails) => void;

	// DeleteWorktreeModal
	deleteWorktreeModalOpen: boolean;
	deleteWorktreeSession: Session | null;
	onCloseDeleteWorktreeModal: () => void;
	onConfirmDeleteWorktree: () => void;
	onConfirmAndDeleteWorktreeOnDisk: (options: { force: boolean }) => Promise<void>;
}

/**
 * AppWorktreeModals - Renders worktree and PR management modals
 *
 * Contains:
 * - WorktreeConfigModal: Configure worktree directory and settings
 * - CreateWorktreeModal: Quick create worktree from context menu
 * - CreatePRModal: Create a pull request from a worktree branch
 * - DeleteWorktreeModal: Remove a worktree session (optionally delete on disk)
 */
export const AppWorktreeModals = memo(function AppWorktreeModals({
	theme,
	activeSession,
	// WorktreeConfigModal
	worktreeConfigModalOpen,
	onCloseWorktreeConfigModal,
	onSaveWorktreeConfig,
	onCreateWorktreeFromConfig,
	onDisableWorktreeConfig,
	// CreateWorktreeModal
	createWorktreeModalOpen,
	createWorktreeSession,
	onCloseCreateWorktreeModal,
	onCreateWorktree,
	// CreatePRModal
	createPRModalOpen,
	createPRSession,
	createPRSourceBranch,
	onCloseCreatePRModal,
	onPRCreated,
	// DeleteWorktreeModal
	deleteWorktreeModalOpen,
	deleteWorktreeSession,
	onCloseDeleteWorktreeModal,
	onConfirmDeleteWorktree,
	onConfirmAndDeleteWorktreeOnDisk,
}: AppWorktreeModalsProps) {
	// Determine session for PR modal - uses createPRSession if set, otherwise activeSession
	const prSession = createPRSession || activeSession;

	// Same shape for Worktree Config: the Left Bar's right-click menu pins the
	// agent it targeted, the header and Settings pin nothing and follow the
	// active agent. Re-read from the store so a rename or config change since the
	// modal opened is reflected, and so the modal and the save/disable callbacks
	// (which resolve the target the same way) cannot diverge.
	const pinnedWorktreeConfigId = useModalStore(
		(s) => (s.modals.get('worktreeConfig')?.data as { session?: Session } | undefined)?.session?.id
	);
	const pinnedWorktreeConfigSession = useSessionStore((s) =>
		pinnedWorktreeConfigId ? s.sessions.find((x) => x.id === pinnedWorktreeConfigId) : undefined
	);
	const worktreeConfigSession = pinnedWorktreeConfigSession ?? activeSession;

	// Only worktree-spawned agents carry `worktreeBranch`/`gitBranches`. The PR
	// modal is now also reachable for a plain git agent (header pill menu, Left
	// Bar menu), which passes its live branch as `createPRSourceBranch`; the
	// branch list still has to be fetched so the base-branch picker offers more
	// than main/master.
	const [fetchedBranches, setFetchedBranches] = useState<string[] | null>(null);

	useEffect(() => {
		if (!createPRModalOpen || !prSession || prSession.gitBranches?.length) {
			setFetchedBranches(null);
			return;
		}
		let cancelled = false;
		void gitService
			.getBranches(resolveGitCwd(prSession), resolveGitSshRemoteId(prSession))
			.then((branches) => {
				if (!cancelled) setFetchedBranches(branches);
			});
		return () => {
			cancelled = true;
		};
	}, [createPRModalOpen, prSession?.id, prSession?.gitBranches?.length]);

	// The PR request outlives this form (prCreationStore), so the settlement is
	// reported from here - a host that is always mounted - rather than from the
	// modal, which is gone the moment the user closes it.
	usePRCreationNotifier(
		createPRModalOpen && prSession ? prRunKey(prSession.cwd) : null,
		onPRCreated,
		onCloseCreatePRModal
	);

	const prSourceBranch =
		prSession?.worktreeBranch || createPRSourceBranch || prSession?.gitBranches?.[0] || 'main';
	const prAvailableBranches = prSession?.gitBranches?.length
		? prSession.gitBranches
		: (fetchedBranches ?? ['main', 'master']);

	return (
		<>
			{/* --- WORKTREE CONFIG MODAL --- */}
			{worktreeConfigModalOpen && worktreeConfigSession && (
				<LazyBoundary>
					<WorktreeConfigModal
						isOpen={worktreeConfigModalOpen}
						onClose={onCloseWorktreeConfigModal}
						theme={theme}
						session={worktreeConfigSession}
						onSaveConfig={onSaveWorktreeConfig}
						onCreateWorktree={onCreateWorktreeFromConfig}
						onDisableConfig={onDisableWorktreeConfig}
					/>
				</LazyBoundary>
			)}

			{/* --- CREATE WORKTREE MODAL (quick create from context menu) --- */}
			{createWorktreeModalOpen && createWorktreeSession && (
				<LazyBoundary>
					<CreateWorktreeModal
						isOpen={createWorktreeModalOpen}
						onClose={onCloseCreateWorktreeModal}
						theme={theme}
						session={createWorktreeSession}
						onCreateWorktree={onCreateWorktree}
					/>
				</LazyBoundary>
			)}

			{/* --- CREATE PR MODAL --- */}
			{createPRModalOpen && prSession && (
				<LazyBoundary>
					<CreatePRModal
						isOpen={createPRModalOpen}
						onClose={onCloseCreatePRModal}
						theme={theme}
						worktreePath={prSession.cwd}
						worktreeBranch={prSourceBranch}
						agentName={prSession.name}
						sessionId={prSession.id}
						sshRemoteId={resolveGitSshRemoteId(prSession)}
						availableBranches={prAvailableBranches}
					/>
				</LazyBoundary>
			)}

			{/* --- DELETE WORKTREE MODAL --- */}
			{deleteWorktreeModalOpen && deleteWorktreeSession && (
				<LazyBoundary>
					<DeleteWorktreeModal
						theme={theme}
						session={deleteWorktreeSession}
						onClose={onCloseDeleteWorktreeModal}
						onConfirm={onConfirmDeleteWorktree}
						onConfirmAndDelete={onConfirmAndDeleteWorktreeOnDisk}
					/>
				</LazyBoundary>
			)}
		</>
	);
});
