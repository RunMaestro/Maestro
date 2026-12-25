import { useRef, useState } from 'react';
import type { Theme } from '../types';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { Modal, ModalFooter } from './ui/Modal';
import { FormInput } from './ui/FormInput';
import { projectFolderDisplayName } from '../utils/studioThreads';

export function StudioCommitModal({
	theme,
	cwd,
	busy,
	onCommit,
	onClose,
}: {
	theme: Theme;
	cwd: string;
	busy: boolean;
	onCommit: (message: string) => void;
	onClose: () => void;
}) {
	const [message, setMessage] = useState('');
	const inputRef = useRef<HTMLInputElement>(null);
	const submit = () => {
		if (message.trim() && !busy) onCommit(message.trim());
	};
	return (
		<Modal
			portal
			theme={theme}
			title="Commit all changes"
			subtitle={projectFolderDisplayName(cwd)}
			priority={MODAL_PRIORITIES.GIT_COMMIT}
			onClose={() => {
				if (!busy) onClose();
			}}
			initialFocusRef={inputRef}
			footer={
				<ModalFooter
					theme={theme}
					onCancel={() => {
						if (!busy) onClose();
					}}
					onConfirm={submit}
					confirmLabel={busy ? 'Committing...' : 'Commit'}
					confirmDisabled={busy || !message.trim()}
				/>
			}
		>
			<FormInput
				ref={inputRef}
				theme={theme}
				label="Commit message"
				disabled={busy}
				value={message}
				onChange={setMessage}
				onSubmit={submit}
				submitEnabled={!busy && Boolean(message.trim())}
				helperText="Stages and commits every pending change in this repository, including new files."
			/>
		</Modal>
	);
}
