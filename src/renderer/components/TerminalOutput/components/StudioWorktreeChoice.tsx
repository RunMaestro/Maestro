import { useId, useRef, useState } from 'react';
import { ChevronDown, GitBranch } from 'lucide-react';
import type { Theme } from '../../../types';
import { useSessionStore } from '../../../stores/sessionStore';
import { moveConversationToWorktree } from '../../../services/studioProviderSwitch';

/**
 * Where a thread that has not started works: the folder as it is, or a worktree
 * of its own, so two threads never edit the same files at once.
 */
export function StudioWorktreeChoice({ theme, sessionId }: { theme: Theme; sessionId: string }) {
	const session = useSessionStore((s) => s.sessions.find((x) => x.id === sessionId));
	const [open, setOpen] = useState(false);
	const [branch, setBranch] = useState(`thread/${sessionId.slice(0, 6)}`);
	const [creating, setCreating] = useState(false);
	const buttonRef = useRef<HTMLButtonElement>(null);
	const inputId = useId();
	if (!session?.isGitRepo) return null;
	if (session.worktreeOf) {
		return (
			<span className="inline-flex min-w-0 items-center gap-2" title={session.cwd}>
				<GitBranch size={15} className="shrink-0" aria-hidden="true" />
				<span className="truncate">Its own worktree, on {session.worktreeBranch}</span>
			</span>
		);
	}

	const create = async () => {
		if (creating || !branch.trim()) return;
		setCreating(true);
		await moveConversationToWorktree(sessionId, branch);
		setCreating(false);
	};

	return (
		<>
			<button
				ref={buttonRef}
				type="button"
				onClick={() => setOpen((v) => !v)}
				aria-expanded={open}
				className="inline-flex min-w-0 items-center gap-2 px-2 py-1 rounded-lg font-medium"
				style={{ color: theme.colors.textMain, border: `1px solid ${theme.colors.border}` }}
			>
				<GitBranch size={15} className="shrink-0" aria-hidden="true" />
				<span className="truncate">Current checkout</span>
				<ChevronDown size={14} className="shrink-0" aria-hidden="true" />
			</button>
			{open && (
				<form
					data-studio-worktree-form
					onSubmit={(e) => {
						e.preventDefault();
						void create();
					}}
					onKeyDown={(e) => {
						if (e.key !== 'Escape' || creating) return;
						e.stopPropagation();
						setOpen(false);
						buttonRef.current?.focus();
					}}
				>
					<p>
						Threads in the current checkout share its files. A worktree gives this one its own copy,
						on a new branch.
					</p>
					<label htmlFor={inputId} style={{ color: theme.colors.textMain }}>
						New branch
					</label>
					<div className="flex gap-2">
						<input
							id={inputId}
							autoFocus
							value={branch}
							disabled={creating}
							onChange={(e) => setBranch(e.target.value)}
							style={{ color: theme.colors.textMain }}
						/>
						<button
							type="submit"
							disabled={creating || !branch.trim()}
							style={{ color: theme.colors.textMain }}
						>
							{creating ? 'Creating...' : 'Use a new worktree'}
						</button>
					</div>
				</form>
			)}
		</>
	);
}
