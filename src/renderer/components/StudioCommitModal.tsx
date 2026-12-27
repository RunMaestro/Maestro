import { useRef, useState } from 'react';
import type { Theme } from '../types';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { Modal, ModalFooter } from './ui/Modal';
import { isImeComposing } from '../utils/ime';
import { projectFolderDisplayName } from '../utils/studioThreads';

export interface CommitFile {
	path: string;
	/** What Git calls it now: "staged", "partly staged", "new", "deleted". */
	notes: string[];
	/** This thread's own edits touched it. */
	own?: boolean;
}

const files = (count: number) => `${count} ${count === 1 ? 'file' : 'files'}`;

/** The thread's own files first; everything else apart, so it is never committed unseen. */
function groupFiles(listed: CommitFile[]): { title: string; files: CommitFile[] }[] {
	const own = listed.filter((file) => file.own);
	const others = listed.filter((file) => !file.own);
	return [
		{ title: 'Changed by this thread', files: own },
		{
			title: own.length > 0 ? 'Other changes in this folder' : 'Changes in this folder',
			files: others,
		},
	].filter((group) => group.files.length > 0);
}

export function StudioCommitModal({
	theme,
	cwd,
	branch,
	files: listed,
	initialSelection,
	unsentComments,
	busy,
	onCommit,
	onClose,
}: {
	theme: Theme;
	cwd: string;
	branch?: string;
	files: CommitFile[];
	initialSelection: ReadonlySet<string>;
	/** Review comments still waiting in this thread; a commit takes their lines out of the diff. */
	unsentComments: number;
	busy: boolean;
	onCommit: (message: string, paths: string[]) => void;
	onClose: () => void;
}) {
	const [message, setMessage] = useState('');
	const [selected, setSelected] = useState(initialSelection);
	const inputRef = useRef<HTMLTextAreaElement>(null);
	const chosen = listed.filter((file) => selected.has(file.path)).map((file) => file.path);
	const groups = groupFiles(listed);
	const ready = !busy && chosen.length > 0 && Boolean(message.trim());
	const submit = () => {
		if (ready) onCommit(message.trim(), chosen);
	};
	const close = () => {
		if (!busy) onClose();
	};
	const toggle = (path: string) =>
		setSelected((prev) => {
			const next = new Set(prev);
			if (!next.delete(path)) next.add(path);
			return next;
		});
	const folder = projectFolderDisplayName(cwd);

	return (
		<Modal
			portal
			theme={theme}
			title="Commit"
			subtitle={branch ? `To ${branch} in ${folder}` : folder}
			priority={MODAL_PRIORITIES.GIT_COMMIT}
			width={560}
			onClose={close}
			initialFocusRef={inputRef}
			footer={
				<ModalFooter
					theme={theme}
					onCancel={close}
					onConfirm={submit}
					confirmLabel={
						busy ? 'Committing...' : chosen.length > 0 ? `Commit ${files(chosen.length)}` : 'Commit'
					}
					confirmDisabled={!ready}
				/>
			}
		>
			<div data-studio-commit style={{ color: theme.colors.textMain }}>
				<label htmlFor="studio-commit-message">Commit message</label>
				<textarea
					id="studio-commit-message"
					ref={inputRef}
					rows={3}
					disabled={busy}
					value={message}
					onChange={(e) => setMessage(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !isImeComposing(e)) submit();
					}}
				/>
				<div className="flex items-center justify-between">
					<span>Files</span>
					<button
						type="button"
						disabled={busy}
						onClick={() =>
							setSelected(
								new Set(chosen.length === listed.length ? [] : listed.map((file) => file.path))
							)
						}
						style={{ color: theme.colors.textDim }}
					>
						{chosen.length === listed.length ? 'Select none' : 'Select all'}
					</button>
				</div>
				<div data-studio-commit-files className="scrollbar-thin">
					{groups.map((group) => (
						<div key={group.title}>
							{groups.length > 1 && <p style={{ color: theme.colors.textDim }}>{group.title}</p>}
							<ul aria-label={group.title}>
								{group.files.map((file) => (
									<li key={file.path}>
										<label>
											<input
												type="checkbox"
												disabled={busy}
												checked={selected.has(file.path)}
												onChange={() => toggle(file.path)}
												style={{ accentColor: theme.colors.accent }}
											/>
											<span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{file.path}</span>
											{file.notes.length > 0 && (
												<span style={{ color: theme.colors.textDim }}>{file.notes.join(', ')}</span>
											)}
										</label>
									</li>
								))}
							</ul>
						</div>
					))}
				</div>
				{unsentComments > 0 && (
					<p style={{ color: theme.colors.warning }}>
						{unsentComments === 1
							? '1 review comment is not sent yet. Send it first if the agent should act on it.'
							: `${unsentComments} review comments are not sent yet. Send them first if the agent should act on them.`}
					</p>
				)}
			</div>
		</Modal>
	);
}
