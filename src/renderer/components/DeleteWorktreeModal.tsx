import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Trash2 } from 'lucide-react';
import type { Theme, Session } from '../types';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { Modal } from './ui/Modal';
import { Spinner } from './ui/Spinner';
import {
	contrastForegroundOn,
	getStatusForeground,
	transparentize,
} from '../../shared/colorContrast';
import {
	describeWorktreeRemovalRisks,
	worktreeRemovalNeedsForce,
	type WorktreeRemovalStatus,
} from '../../shared/worktreeRemoval';
import { checkWorktreeRemoval, worktreeDeletionBlocker } from '../services/worktreeRemoval';
import { Checkbox } from './ui/Checkbox';

interface DeleteWorktreeModalProps {
	theme: Theme;
	session: Session;
	onClose: () => void;
	onConfirm: () => void;
	onConfirmAndDelete: (options: { force: boolean }) => Promise<void>;
}

/**
 * DeleteWorktreeModal - Confirmation modal for deleting a worktree session
 *
 * Provides three options:
 * - Cancel: Close without action
 * - Confirm: Remove the sub-agent but keep the worktree directory on disk
 * - Confirm and Delete on Disk: Remove the sub-agent AND delete the worktree directory
 *
 * The folder is checked when the dialog opens. Work the deletion would destroy is
 * listed, and the person must tick the box under it before the folder can go.
 */
export function DeleteWorktreeModal({
	theme,
	session,
	onClose,
	onConfirm,
	onConfirmAndDelete,
}: DeleteWorktreeModalProps) {
	const confirmButtonRef = useRef<HTMLButtonElement>(null);
	const [isDeleting, setIsDeleting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [status, setStatus] = useState<WorktreeRemovalStatus | null>(null);
	const [removalRefused, setRemovalRefused] = useState(false);
	const [deleteAnyway, setDeleteAnyway] = useState(false);
	const blocker = worktreeDeletionBlocker(session);
	const risks = status ? describeWorktreeRemovalRisks(status) : [];
	const needsForce = removalRefused || (status !== null && worktreeRemovalNeedsForce(status));
	const canDelete = !blocker && status !== null && (!needsForce || deleteAnyway);

	useEffect(() => {
		if (blocker) return;
		let stale = false;
		void checkWorktreeRemoval(session).then((result) => {
			if (!stale) setStatus(result);
		});
		return () => {
			stale = true;
		};
		// One check per opened dialog: the agent's record changes on every streamed chunk.
	}, [session.id, blocker]);
	const errorFg = getStatusForeground(theme.colors, 'error');
	const softErrorBg = transparentize(theme.colors.error, theme.colors.bgSidebar, 0.6);
	const softErrorFg = contrastForegroundOn(softErrorBg, theme.colors);

	const handleConfirm = () => {
		onConfirm();
		onClose();
	};

	const handleConfirmAndDelete = async () => {
		if (!canDelete) return;
		setIsDeleting(true);
		setError(null);
		try {
			await onConfirmAndDelete({ force: needsForce });
			onClose();
		} catch (err) {
			setError(err instanceof Error ? err.message : 'Failed to delete worktree');
			// Work that appeared after the check, or a folder git will not remove.
			setRemovalRefused(true);
			setDeleteAnyway(false);
			setIsDeleting(false);
		}
	};

	return (
		<Modal
			theme={theme}
			title="Delete Worktree"
			subtitle={session.name}
			priority={MODAL_PRIORITIES.CONFIRM}
			onClose={onClose}
			headerIcon={<Trash2 className="w-4 h-4" style={{ color: theme.colors.error }} />}
			width={540}
			zIndex={10000}
			initialFocusRef={confirmButtonRef}
			footer={
				<div className="flex gap-2 w-full flex-nowrap">
					{isDeleting ? (
						<button
							type="button"
							disabled
							className="px-3 py-1.5 rounded transition-colors outline-none flex items-center justify-center gap-1.5 text-xs whitespace-nowrap ml-auto"
							style={{
								backgroundColor: theme.colors.error,
								color: errorFg,
								opacity: 0.7,
							}}
						>
							<Spinner size={12} />
							Deleting...
						</button>
					) : (
						<>
							<button
								type="button"
								onClick={onClose}
								onKeyDown={(e) => {
									if (e.key === 'Enter') {
										e.stopPropagation();
										onClose();
									}
								}}
								className="px-3 py-1.5 rounded border hover:bg-white/5 transition-colors outline-none focus:ring-2 focus:ring-offset-1 text-xs whitespace-nowrap mr-auto"
								style={{
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
							>
								Cancel
							</button>
							<button
								ref={confirmButtonRef}
								type="button"
								onClick={handleConfirm}
								onKeyDown={(e) => {
									if (e.key === 'Enter') {
										e.stopPropagation();
										handleConfirm();
									}
								}}
								className="px-3 py-1.5 rounded transition-colors outline-none focus:ring-2 focus:ring-offset-1 text-xs whitespace-nowrap"
								style={{
									backgroundColor: softErrorBg,
									color: softErrorFg,
								}}
							>
								Remove
							</button>
							<button
								type="button"
								onClick={handleConfirmAndDelete}
								disabled={!canDelete}
								onKeyDown={(e) => {
									if (e.key === 'Enter') {
										e.stopPropagation();
										handleConfirmAndDelete();
									}
								}}
								className="px-3 py-1.5 rounded transition-colors outline-none focus:ring-2 focus:ring-offset-1 text-xs whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed"
								style={{
									backgroundColor: theme.colors.error,
									color: errorFg,
								}}
							>
								Remove and Delete
							</button>
						</>
					)}
				</div>
			}
		>
			<div className="flex gap-4">
				<div
					className="flex-shrink-0 p-2 rounded-full h-fit"
					style={{ backgroundColor: `${theme.colors.error}20` }}
				>
					<AlertTriangle className="w-5 h-5" style={{ color: theme.colors.error }} />
				</div>
				<div className="min-w-0 flex-1 space-y-3">
					<p className="leading-relaxed" style={{ color: theme.colors.textMain }}>
						Delete worktree session "<span className="font-semibold">{session.name}</span>"?
					</p>
					<div className="text-sm space-y-2" style={{ color: theme.colors.textDim }}>
						<p>
							<strong style={{ color: theme.colors.textMain }}>Remove:</strong> Removes the
							sub-agent from Maestro but keeps the git worktree directory on disk.
						</p>
						<p>
							<strong style={{ color: theme.colors.textMain }}>Remove and Delete:</strong> Removes
							the sub-agent AND permanently deletes the worktree directory from disk.
						</p>
					</div>
					{session.cwd && (
						<p
							className="text-xs font-mono px-2 py-1.5 rounded truncate"
							style={{
								backgroundColor: theme.colors.bgActivity,
								color: theme.colors.textDim,
							}}
							title={session.cwd}
						>
							{session.cwd}
						</p>
					)}
					{!blocker && status === null && (
						<p
							className="text-xs flex items-center gap-1.5"
							style={{ color: theme.colors.textDim }}
						>
							<Spinner size={12} />
							Checking for uncommitted work...
						</p>
					)}
					{(blocker || risks.length > 0) && (
						<div
							role="status"
							className="text-xs space-y-1 px-2 py-1.5 rounded border select-text"
							style={{
								borderColor: needsForce ? theme.colors.error : theme.colors.border,
								color: theme.colors.textMain,
							}}
						>
							{blocker ? <p>{blocker}</p> : risks.map((risk) => <p key={risk}>{risk}</p>)}
						</div>
					)}
					{error && (
						<p className="text-xs" style={{ color: theme.colors.error }}>
							{error}
						</p>
					)}
					{!blocker && needsForce && (
						<label
							className="flex items-center gap-2 text-xs cursor-pointer"
							style={{ color: theme.colors.textMain }}
						>
							<Checkbox
								theme={theme}
								checked={deleteAnyway}
								disabled={isDeleting}
								onChange={setDeleteAnyway}
							/>
							Delete the folder anyway
						</label>
					)}
				</div>
			</div>
		</Modal>
	);
}

export default DeleteWorktreeModal;
