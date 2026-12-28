import { useState, useEffect, useRef } from 'react';
import { GitBranch } from 'lucide-react';
import { Modal, ModalFooter } from './ui/Modal';
import { GhCliStatusBanner } from './shared/GhCliStatusBanner';
import { InlineAlert } from './shared/InlineAlert';
import type { Theme, Session } from '../types';
import { useGhCliStatus } from '../hooks/git/useGhCliStatus';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { sanitizeGitBranchName } from '../../shared/gitUtils';
import { isImeComposing } from '../utils/ime';
import { gitService } from '../services/git';
import { captureException } from '../utils/sentry';
import { getSessionSshRemoteId } from '../utils/sessionHelpers';

interface CreateWorktreeModalProps {
	isOpen: boolean;
	onClose: () => void;
	theme: Theme;
	session: Session;
	onCreateWorktree: (branchName: string, baseBranch?: string) => Promise<void>;
}

/**
 * CreateWorktreeModal - Small modal for quickly creating a worktree from the session context menu
 *
 * This is a focused modal that just accepts a branch name input.
 * For full worktree configuration (base directory, watch settings), use WorktreeConfigModal.
 */
export function CreateWorktreeModal({
	isOpen,
	onClose,
	theme,
	session,
	onCreateWorktree,
}: CreateWorktreeModalProps) {
	// Form state
	const [branchName, setBranchName] = useState('');
	const [baseBranch, setBaseBranch] = useState('');
	const [branches, setBranches] = useState<string[]>([]);
	const [branchLoadError, setBranchLoadError] = useState(false);
	const [isCreating, setIsCreating] = useState(false);
	const [error, setError] = useState<string | null>(null);

	// gh CLI status
	const ghCliStatus = useGhCliStatus({ enabled: isOpen });

	// Input ref for auto-focus
	const inputRef = useRef<HTMLInputElement>(null);

	const sshRemoteId = getSessionSshRemoteId(session);

	// Reset state on open
	useEffect(() => {
		if (isOpen) {
			setBranchName('');
			setBaseBranch('');
			setBranches([]);
			setBranchLoadError(false);
			setError(null);
		}
	}, [isOpen]);

	// Fetch branches when the modal opens so the user can pick a base.
	// Sort current branch first, then main/master, then alphabetical - same
	// ordering as the Auto Run worktree picker so the two flows feel uniform.
	useEffect(() => {
		if (!isOpen) return;

		let cancelled = false;
		Promise.all([
			gitService.getBranches(session.cwd, sshRemoteId),
			window.maestro.git.branch(session.cwd, sshRemoteId),
		])
			.then(([result, branchResult]) => {
				if (cancelled) return;
				const currentBranch = branchResult.stdout?.trim() || '';
				const sorted = [...result].sort((a, b) => {
					if (a === currentBranch && b !== currentBranch) return -1;
					if (a !== currentBranch && b === currentBranch) return 1;
					const aIsMain = a === 'main' || a === 'master';
					const bIsMain = b === 'main' || b === 'master';
					if (aIsMain && !bIsMain) return -1;
					if (!aIsMain && bIsMain) return 1;
					return a.localeCompare(b);
				});
				setBranches(sorted);
				if (sorted.length > 0) {
					setBaseBranch(sorted[0]);
				}
			})
			.catch((err) => {
				if (cancelled) return;
				captureException(err, { extra: { cwd: session.cwd, sshRemoteId } });
				setBranchLoadError(true);
				setBranches([]);
			});

		return () => {
			cancelled = true;
		};
	}, [isOpen, session.cwd, sshRemoteId]);

	const handleCreate = async () => {
		const trimmedName = sanitizeGitBranchName(branchName);
		if (!trimmedName) {
			setError('Please enter a valid branch name');
			return;
		}

		setIsCreating(true);
		setError(null);

		try {
			await onCreateWorktree(trimmedName, baseBranch || undefined);
			onClose();
		} catch (err) {
			setError(err instanceof Error ? err.message : 'Failed to create worktree');
		} finally {
			setIsCreating(false);
		}
	};

	const handleKeyDown = (e: React.KeyboardEvent) => {
		if (e.key === 'Enter' && branchName.trim() && !isCreating && !isImeComposing(e)) {
			handleCreate();
		}
	};

	if (!isOpen) return null;

	const hasWorktreeConfig = !!session.worktreeConfig?.basePath;

	return (
		<Modal
			theme={theme}
			title="Create New Worktree"
			subtitle={session.name}
			headerIcon={<GitBranch className="w-5 h-5" style={{ color: theme.colors.accent }} />}
			priority={MODAL_PRIORITIES.CREATE_WORKTREE}
			onClose={onClose}
			width={448}
			closeOnBackdropClick
			initialFocusRef={inputRef}
			layerOptions={{ focusTrap: 'lenient' }}
			contentClassName="p-4 space-y-4 overflow-y-auto flex-1 min-h-0"
			footer={
				<ModalFooter
					theme={theme}
					onCancel={() => {
						if (!isCreating) onClose();
					}}
					onConfirm={handleCreate}
					confirmLabel={isCreating ? 'Creating...' : 'Create'}
					confirmDisabled={!branchName.trim() || isCreating}
				/>
			}
		>
			<GhCliStatusBanner theme={theme} status={ghCliStatus} mode="recommended" />

			{/* No base path configured warning */}
			{!hasWorktreeConfig && (
				<InlineAlert theme={theme} tone="warning" title="No worktree directory configured">
					A default directory will be used. Configure a custom directory in the Worktree settings.
				</InlineAlert>
			)}

			{/* Base Branch Selector */}
			<div>
				<label
					className="text-xs font-bold uppercase mb-1.5 block"
					style={{ color: theme.colors.textDim }}
				>
					Base Branch
				</label>
				<select
					value={baseBranch}
					onChange={(e) => setBaseBranch(e.target.value)}
					disabled={isCreating || branchLoadError || branches.length === 0}
					className="w-full px-3 py-2 rounded border outline-none text-sm"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: branchLoadError ? theme.colors.error : theme.colors.border,
						color: theme.colors.textMain,
					}}
				>
					{branches.length === 0 && !branchLoadError && <option value="">Loading branches…</option>}
					{branches.map((b) => (
						<option key={b} value={b}>
							{b}
						</option>
					))}
				</select>
				{branchLoadError && (
					<p className="text-xs mt-1" style={{ color: theme.colors.error }}>
						Could not load branches - new branch will be created from current HEAD.
					</p>
				)}
			</div>

			{/* Branch Name Input */}
			<div>
				<label
					className="text-xs font-bold uppercase mb-1.5 block"
					style={{ color: theme.colors.textDim }}
				>
					Branch Name
				</label>
				<input
					ref={inputRef}
					type="text"
					value={branchName}
					onChange={(e) =>
						setBranchName(sanitizeGitBranchName(e.target.value, { allowIncomplete: true }))
					}
					onKeyDown={handleKeyDown}
					placeholder="feature-xyz"
					className="w-full px-3 py-2 rounded border bg-transparent outline-none text-sm"
					style={{
						borderColor: theme.colors.border,
						color: theme.colors.textMain,
					}}
					disabled={isCreating}
					autoFocus
				/>
				{hasWorktreeConfig && (
					<p className="text-2xs mt-1" style={{ color: theme.colors.textDim }}>
						Will be created at: {session.worktreeConfig?.basePath}/{branchName || '...'}
					</p>
				)}
			</div>

			{/* Error message */}
			{error && (
				<InlineAlert theme={theme} tone="error" bodyClassName="break-all">
					{error}
				</InlineAlert>
			)}
		</Modal>
	);
}

export default CreateWorktreeModal;
