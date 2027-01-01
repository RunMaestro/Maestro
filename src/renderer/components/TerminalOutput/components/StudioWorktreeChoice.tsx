import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, GitBranch } from 'lucide-react';
import type { Theme } from '../../../types';
import { useGitBranch } from '../../../contexts/GitStatusContext';
import { resolveGitCwd, resolveGitSshRemoteId } from '../../../hooks/git/useGitAgentActions';
import { usePhoneLayout } from '../../../hooks/ui/useViewportBreakpoint';
import { gitService } from '../../../services/git';
import { useSessionStore } from '../../../stores/sessionStore';
import { useThreadMoveStore } from '../../../stores/threadMoveStore';
import { moveConversationToWorktree } from '../../../services/studioProviderSwitch';

/**
 * Where a thread that has not started works: the folder as it is, or a worktree
 * of its own, so two threads never edit the same files at once.
 */
export function StudioWorktreeChoice({ theme, sessionId }: { theme: Theme; sessionId: string }) {
	const session = useSessionStore((s) => s.sessions.find((x) => x.id === sessionId));
	const [open, setOpen] = useState(false);
	const [branch, setBranch] = useState(`thread/${sessionId.slice(0, 6)}`);
	const creating = useThreadMoveStore((s) => s.moving.has(sessionId));
	const buttonRef = useRef<HTMLButtonElement>(null);
	const inputId = useId();
	const { getBranchInfo } = useGitBranch();
	// A phone browser polls no branches, to save its connection, so it asks once.
	const asks = usePhoneLayout();
	const [asked, setAsked] = useState<string>();
	const { cwd, isGitRepo } = session ?? {};
	useEffect(() => {
		if (!asks || !isGitRepo) return;
		const current = useSessionStore.getState().sessions.find((x) => x.id === sessionId);
		if (!current) return;
		let live = true;
		void gitService
			.getStatus(resolveGitCwd(current), resolveGitSshRemoteId(current))
			.then((status) => {
				if (live) setAsked(status.branch);
			});
		return () => {
			live = false;
		};
	}, [asks, isGitRepo, cwd, sessionId]);
	const onBranch = getBranchInfo(sessionId)?.branch || asked;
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
		await moveConversationToWorktree(sessionId, branch);
	};

	return (
		<>
			<button ref={buttonRef} type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
				<GitBranch size={14} className="shrink-0" aria-hidden="true" />
				<span className="truncate">
					{creating
						? 'Creating separate copy...'
						: onBranch
							? `Work in this folder (${onBranch})`
							: 'Work in this folder'}
				</span>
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
						Keep your changes separate from the original files by giving this thread its own copy on
						a new branch.
					</p>
					<label htmlFor={inputId} style={{ color: theme.colors.textMain }}>
						Branch name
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
							{creating ? 'Creating...' : 'Use a separate copy'}
						</button>
					</div>
				</form>
			)}
		</>
	);
}
