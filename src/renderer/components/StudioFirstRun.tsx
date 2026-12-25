import { useState } from 'react';
import { FolderOpen } from 'lucide-react';
import type { Theme } from '../types';
import { pickDirectory } from '../services/pathPicker';
import { createQuickConversation } from '../services/studioProviderSwitch';
import { Spinner } from './ui/Spinner';

/** Nothing exists yet: one step to a working thread, and the way to a full agent. */
export function StudioFirstRun({ theme, onNewAgent }: { theme: Theme; onNewAgent: () => void }) {
	const [starting, setStarting] = useState(false);

	const openFolder = async () => {
		const folder = await pickDirectory({ title: 'Open Project Folder' });
		if (!folder) return;
		setStarting(true);
		try {
			await createQuickConversation({ workingDir: folder });
		} finally {
			setStarting(false);
		}
	};

	return (
		<div data-studio-first-run>
			<h1 style={{ color: theme.colors.textMain }}>What should we work on?</h1>
			<p style={{ color: theme.colors.textDim }}>
				Open a project folder to start a thread. Maestro runs the coding CLI you already use, with
				its own login, settings and tools.
			</p>
			<div>
				<button
					type="button"
					data-primary
					autoFocus
					disabled={starting}
					onClick={() => void openFolder()}
					style={{ backgroundColor: theme.colors.accent, color: theme.colors.accentForeground }}
				>
					{starting ? <Spinner size={16} /> : <FolderOpen size={17} aria-hidden="true" />}
					Open a folder
				</button>
				<button type="button" onClick={onNewAgent} style={{ color: theme.colors.textMain }}>
					Set up an agent instead
				</button>
			</div>
			<p style={{ color: theme.colors.textDim }}>
				A thread starts with full access, so the agent edits files and runs commands without asking.
				Change that under the message box at any time.
			</p>
		</div>
	);
}
