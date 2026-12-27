/** "I want it differently": the person's words instead of an answer Pianola gave. */

import { useState } from 'react';
import { enqueuePromptForTab } from '../../services/queuedPrompt';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';
import { Notice, PnlButton } from './controls';
import { refreshPianolaFeed } from './usePianolaFeed';

export function ChangeAnswer({
	id,
	question,
	tell,
	onClose,
}: {
	id: string;
	question: string;
	/** The chat that has to act on it. Without one, it only counts from the next time on. */
	tell?: { agentId: string; tabId: string };
	onClose: () => void;
}) {
	const [text, setText] = useState('');
	const [sent, setSent] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const change = async (): Promise<void> => {
		const wanted = text.trim();
		if (!wanted) return;
		setError(null);
		if (tell && !sent) {
			const taken = enqueuePromptForTab({
				sessionId: tell.agentId,
				tabId: tell.tabId,
				text: `About "${question}": ${wanted}`,
				typed: wanted,
				expandCommands: false,
			});
			if (!taken) return setError('Not sent: that chat is closed.');
			setSent(true);
		}
		try {
			await window.maestro.pianola.changeDecided(id, wanted);
			await refreshPianolaFeed();
			onClose();
		} catch (cause) {
			setError(`Pianola could not note it for the next time: ${ipcErrorMessage(cause)}`);
		}
	};
	return (
		<form
			className="pnl-reply mt-2"
			onSubmit={(event) => {
				event.preventDefault();
				void change();
			}}
		>
			<input
				className="pnl-field"
				autoFocus
				value={text}
				aria-label={`What do you want instead? ${question}`}
				placeholder={tell ? 'What do you want instead?' : 'What should it say next time?'}
				onChange={(event) => setText(event.target.value)}
				onKeyDown={(event) => event.key === 'Escape' && onClose()}
			/>
			<PnlButton type="submit" kind="primary" disabled={!text.trim()}>
				{sent ? 'Try again' : tell ? 'Change it' : 'Remember it'}
			</PnlButton>
			<PnlButton kind="quiet" onClick={onClose}>
				Cancel
			</PnlButton>
			{error && <Notice tone="error">{error}</Notice>}
		</form>
	);
}
