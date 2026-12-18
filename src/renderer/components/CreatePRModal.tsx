import React, { useState, useEffect } from 'react';
import { GitPullRequest, ExternalLink } from 'lucide-react';
import { Modal, MODAL_BUTTON_BASE_CLASS, MODAL_BUTTON_SECONDARY_CLASS } from './ui/Modal';
import { Spinner } from './ui/Spinner';
import { GhCliStatusBanner } from './shared/GhCliStatusBanner';
import { InlineAlert } from './shared/InlineAlert';
import type { Theme } from '../types';
import { useGhCliStatus } from '../hooks/git/useGhCliStatus';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { openUrl } from '../utils/openUrl';
import { usePRCreationStore, selectPRRun, prRunKey } from '../stores/prCreationStore';
import { PullRequestDraftButton } from './PullRequestDraftButton';

/**
 * Renders error text with URLs converted to clickable links
 */
function renderErrorWithLinks(error: string, theme: Theme): React.ReactNode {
	// Match URLs in the error text
	const urlRegex = /(https?:\/\/[^\s]+)/g;
	const parts = error.split(urlRegex);

	if (parts.length === 1) {
		// No URLs found
		return error;
	}

	return parts.map((part, index) => {
		if (urlRegex.test(part)) {
			// Reset lastIndex since we're reusing the regex
			urlRegex.lastIndex = 0;
			// Extract PR number or use shortened URL
			const prMatch = part.match(/\/pull\/(\d+)/);
			const displayText = prMatch ? `PR #${prMatch[1]}` : 'View PR';
			return (
				<button
					key={index}
					type="button"
					className="inline-flex items-center gap-1 underline hover:opacity-80"
					style={{ color: theme.colors.error }}
					onClick={(e) => {
						e.stopPropagation();
						openUrl(part);
					}}
				>
					{displayText}
					<ExternalLink className="w-3 h-3" />
				</button>
			);
		}
		return part;
	});
}

export interface PRDetails {
	url: string;
	title: string;
	description: string;
	sourceBranch: string;
	targetBranch: string;
	/** Agent the PR was opened from, so the toast and history entry land on it. */
	sessionId?: string;
}

interface CreatePRModalProps {
	isOpen: boolean;
	onClose: () => void;
	theme: Theme;
	// Worktree info
	worktreePath: string;
	worktreeBranch: string;
	/**
	 * Agent whose branch the PR is opened from, shown in the header. Only
	 * `cwd`/branch reach this component, so without it the modal has no way to
	 * say which agent a right-click targeted.
	 */
	agentName?: string;
	/** Agent this repo belongs to, recorded on the in-flight creation. */
	sessionId?: string;
	/** SSH remote the repo lives on, so the push and `gh pr create` run there. */
	sshRemoteId?: string;
	// Available branches for target selection
	availableBranches: string[];
}

/**
 * CreatePRModal - Modal for creating a pull request from a worktree branch
 *
 * Features:
 * - Branch selector with main/master as default
 * - Title input (auto-populated from branch name)
 * - Optional description
 * - "Draft with local model" (when the Git drafts task is assigned a source):
 *   fills the title and description, never submits
 * - gh CLI status checking
 * - Progress indicator during PR creation
 *
 * The request itself belongs to `prCreationStore`, not to this component:
 * closing the form while `gh` is working leaves it working, the menus badge the
 * Create Pull Request row while it runs, reopening lands back here on the same
 * attempt, and the outcome arrives as a toast either way. Nothing here may hold
 * the in-flight state, or a close would throw the PR's result away.
 */
export function CreatePRModal({
	isOpen,
	onClose,
	theme,
	worktreePath,
	worktreeBranch,
	sessionId,
	sshRemoteId,
	availableBranches,
	agentName,
}: CreatePRModalProps) {
	// Form state
	const [targetBranch, setTargetBranch] = useState('main');
	const [title, setTitle] = useState('');
	const [description, setDescription] = useState('');

	// Status state (checked on the SSH remote for remote agents)
	const ghCliStatus = useGhCliStatus({ enabled: isOpen, sshRemoteId });
	const [hasUncommittedChanges, setHasUncommittedChanges] = useState(false);
	const [uncommittedCount, setUncommittedCount] = useState(0);

	// The attempt itself lives in the store, so it survives this form closing.
	const runKey = prRunKey(worktreePath);
	const run = usePRCreationStore(selectPRRun(runKey));
	const isCreating = run?.status === 'running';
	const error = run?.status === 'failed' ? run.error || 'Failed to create PR' : null;

	// Check uncommitted changes and sync form fields on open
	useEffect(() => {
		if (!isOpen) return;
		let cancelled = false;
		window.maestro.git
			.status(worktreePath, sshRemoteId)
			.then((result) => {
				if (cancelled) return;
				const lines = result.stdout
					.trim()
					.split('\n')
					.filter((line: string) => line.length > 0);
				setUncommittedCount(lines.length);
				setHasUncommittedChanges(lines.length > 0);
			})
			.catch(() => {
				if (cancelled) return;
				setHasUncommittedChanges(false);
				setUncommittedCount(0);
			});

		// Re-attaching to an attempt already in flight (or to the one that just
		// failed): show what was actually submitted, not what the branch name
		// suggests.
		const existing = usePRCreationStore.getState().runs[runKey];
		if (existing) {
			setTitle(existing.title);
			setDescription(existing.description);
			setTargetBranch(existing.targetBranch);
		} else {
			// Auto-populate title from branch name
			const branchTitle = worktreeBranch
				.replace(/[-_]/g, ' ')
				.replace(/^(feat|fix|chore|docs|refactor|test|style)[\s:]/i, '$1: ')
				.trim();
			setTitle(branchTitle || worktreeBranch);
		}

		return () => {
			cancelled = true;
		};
	}, [isOpen, worktreeBranch, worktreePath, sshRemoteId, runKey]);

	// Set default target branch (prefer main, fallback to master). The branch
	// list can arrive after mount, so this must not stomp a re-attached run's
	// target.
	useEffect(() => {
		if (isOpen && availableBranches.length > 0) {
			if (usePRCreationStore.getState().runs[runKey]) return;
			if (availableBranches.includes('main')) {
				setTargetBranch('main');
			} else if (availableBranches.includes('master')) {
				setTargetBranch('master');
			} else {
				setTargetBranch(availableBranches[0]);
			}
		}
	}, [isOpen, availableBranches, runKey]);

	// Hands the request to the store and returns. The form stays open showing
	// the spinner, but it no longer owns the outcome: whoever is watching the
	// store reports it, here or in a toast.
	const handleCreatePR = () => {
		if (!ghCliStatus?.authenticated || !title.trim()) return;
		usePRCreationStore.getState().startPRCreation({
			sessionId: sessionId ?? '',
			worktreePath,
			sourceBranch: worktreeBranch,
			targetBranch,
			title: title.trim(),
			description,
			sshRemoteId,
		});
	};

	if (!isOpen) return null;

	const canCreate = ghCliStatus?.authenticated && title.trim() && !isCreating;

	return (
		<Modal
			theme={theme}
			title="Create Pull Request"
			subtitle={agentName}
			headerIcon={<GitPullRequest className="w-5 h-5" style={{ color: theme.colors.accent }} />}
			priority={MODAL_PRIORITIES.CREATE_PR}
			onClose={onClose}
			width={448}
			closeOnBackdropClick
			layerOptions={{ focusTrap: 'lenient' }}
			contentClassName="p-4 space-y-4 overflow-y-auto flex-1 min-h-0"
			footer={
				<>
					<button
						type="button"
						onClick={onClose}
						className={MODAL_BUTTON_SECONDARY_CLASS}
						style={{
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
						title={isCreating ? 'Hide this form - the pull request keeps being created' : undefined}
						data-testid="create-pr-close"
					>
						{isCreating ? 'Run in Background' : 'Cancel'}
					</button>
					<button
						type="button"
						onClick={handleCreatePR}
						disabled={!canCreate}
						className={`${MODAL_BUTTON_BASE_CLASS} font-medium flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed`}
						style={{
							backgroundColor: theme.colors.accent,
							color: theme.colors.accentForeground,
						}}
					>
						{isCreating ? (
							<>
								<Spinner size={16} />
								Creating...
							</>
						) : (
							<>
								<GitPullRequest className="w-4 h-4" />
								Create PR
							</>
						)}
					</button>
				</>
			}
		>
			<GhCliStatusBanner theme={theme} status={ghCliStatus} mode="required" />

			{/* Form (only shown when gh CLI is authenticated) */}
			{ghCliStatus?.authenticated && (
				<>
					{hasUncommittedChanges && (
						<InlineAlert
							theme={theme}
							tone="warning"
							title={`${uncommittedCount} uncommitted change${uncommittedCount !== 1 ? 's' : ''}`}
						>
							Only committed changes will be included in the PR. Uncommitted changes will not be
							pushed.
						</InlineAlert>
					)}

					{/* From branch (read-only) */}
					<div>
						<label
							className="text-xs font-medium mb-1.5 block"
							style={{ color: theme.colors.textDim }}
						>
							From Branch
						</label>
						<div
							className="px-3 py-2 rounded border text-sm"
							style={{
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
								backgroundColor: theme.colors.bgActivity,
							}}
						>
							{worktreeBranch}
						</div>
					</div>

					{/* Target branch */}
					<div>
						<label
							className="text-xs font-medium mb-1.5 block"
							style={{ color: theme.colors.textDim }}
						>
							Target Branch
						</label>
						<select
							value={targetBranch}
							onChange={(e) => setTargetBranch(e.target.value)}
							disabled={isCreating}
							className="w-full px-3 py-2 rounded border bg-transparent outline-none text-sm cursor-pointer disabled:opacity-60"
							style={{
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
						>
							{availableBranches.map((branch) => (
								<option
									key={branch}
									value={branch}
									style={{ backgroundColor: theme.colors.bgSidebar }}
								>
									{branch}
								</option>
							))}
						</select>
					</div>

					{/* Draft the two fields below from the branch. Draws nothing while
					    the Git drafts task is off, which is the default. */}
					<PullRequestDraftButton
						theme={theme}
						cwd={worktreePath}
						baseBranch={targetBranch}
						disabled={isCreating}
						onDraft={(draft) => {
							setTitle(draft.title);
							setDescription(draft.body);
						}}
					/>

					{/* Title */}
					<div>
						<label
							className="text-xs font-medium mb-1.5 block"
							style={{ color: theme.colors.textDim }}
						>
							Title
						</label>
						<input
							type="text"
							value={title}
							onChange={(e) => setTitle(e.target.value)}
							disabled={isCreating}
							placeholder="PR title..."
							className="w-full px-3 py-2 rounded border bg-transparent outline-none text-sm disabled:opacity-60"
							style={{
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
						/>
					</div>

					{/* Description */}
					<div>
						<label
							className="text-xs font-medium mb-1.5 block"
							style={{ color: theme.colors.textDim }}
						>
							Description <span className="opacity-50">(optional)</span>
						</label>
						<textarea
							value={description}
							onChange={(e) => setDescription(e.target.value)}
							disabled={isCreating}
							placeholder="Add a description..."
							// Grows with the text (a drafted body is a paragraph and a
							// list), so it can be read before it is submitted.
							rows={Math.min(10, Math.max(3, description.split('\n').length))}
							className="w-full px-3 py-2 rounded border bg-transparent outline-none text-sm resize-none disabled:opacity-60"
							style={{
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
						/>
					</div>

					{/* Error message */}
					{error && (
						<InlineAlert theme={theme} tone="error" bodyClassName="break-words">
							{renderErrorWithLinks(error, theme)}
						</InlineAlert>
					)}
				</>
			)}
		</Modal>
	);
}

export default CreatePRModal;
