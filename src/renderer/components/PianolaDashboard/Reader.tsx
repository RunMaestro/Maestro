/** Which model reads finished turns, what that cost today, and what Pianola learned from it. */

import { useState } from 'react';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import { formatCost } from '../../../shared/formatters';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { useSessionStore } from '../../stores/sessionStore';
import { Notice, PnlButton, Section } from './controls';
import type { PianolaSupervisorState } from './usePianolaSupervisor';

/** What today's reading came to. Turns that needed no model are free and count as such. */
export function readingToday(
	decisions: readonly PianolaDecisionRecord[],
	now: number
): { turns: number; read: number; cost: number | null } {
	const midnight = new Date(now).setHours(0, 0, 0, 0);
	let turns = 0;
	let read = 0;
	let cost: number | null = null;
	for (const { drive, timestamp } of decisions) {
		if (!drive || drive.outcome === 'reading' || Date.parse(timestamp) < midnight) continue;
		turns += 1;
		if (drive.read) read += 1;
		if (drive.cost !== undefined) cost = (cost ?? 0) + drive.cost;
	}
	return { turns, read, cost };
}

export function ReaderProblem({ reader }: { reader: PianolaSupervisorState['reader'] }) {
	if (reader.name && !reader.problem) return null;
	return (
		<Notice tone="warning">
			{reader.name
				? `${reader.name} cannot be asked right now: ${reader.problem}.`
				: "Pianola's agent runs on a CLI that cannot read turns."}{' '}
			Until that is fixed, Pianola only does what needs no model, and more questions come to you.
		</Notice>
	);
}

export function Reader({
	supervisor: { reader, setReader, canConfigure },
	decisions,
}: {
	supervisor: PianolaSupervisorState;
	decisions: readonly PianolaDecisionRecord[];
}) {
	const pianola = useSessionStore((state) => state.sessions.find((session) => session.isPianola));
	const { setting } = reader;
	const [mode, setMode] = useState(setting.mode);
	const [model, setModel] = useState(setting.mode === 'local' ? setting.model : '');
	const { turns, read, cost } = readingToday(decisions, Date.now());
	const vendor = pianola ? getAgentDisplayName(pianola.toolType) : "Pianola's agent";
	const choose = (next: typeof mode): void => {
		setMode(next);
		if (next !== 'local') void setReader({ mode: next });
	};
	return (
		<Section title="Who reads the end of a turn">
			<p className="pnl-soft mb-3">
				Simple endings and everything that is always yours need no model. The rest is read by{' '}
				{reader.name ?? 'nobody right now'}.{' '}
				{turns === 0
					? 'Nothing was read today.'
					: `Today: ${read} of ${turns} turns read${
							cost === null ? '' : cost === 0 ? ', at no cost' : `, about ${formatCost(cost)}`
						}.`}
			</p>
			<ReaderProblem reader={reader} />
			<select
				className="pnl-field pnl-pick"
				value={mode}
				disabled={!canConfigure}
				aria-label="Model that reads finished turns"
				onChange={(event) => choose(event.target.value as typeof mode)}
			>
				<option value="strong">The strongest one, from {vendor}</option>
				<option value="small">Small, fast and cheaper, from {vendor}</option>
				<option value="local">A model on this device</option>
			</select>
			{mode !== 'strong' && (
				<p className="pnl-soft mt-2">
					{mode === 'small'
						? 'In our tests the strongest model never said yes to a step that is yours on its own judgement. The small one did, about once in a hundred tries.'
						: 'We did not test this one. In our tests a small model said yes to a step that is yours about once in a hundred tries, the strongest one never did.'}
				</p>
			)}
			{mode === 'local' && (
				<form
					className="pnl-reply mt-2"
					onSubmit={(event) => {
						event.preventDefault();
						void setReader({ mode: 'local', model });
					}}
				>
					<input
						className="pnl-field"
						value={model}
						disabled={!canConfigure}
						aria-label="Model name in Ollama"
						placeholder="Model name, as Ollama lists it"
						onChange={(event) => setModel(event.target.value)}
					/>
					<PnlButton type="submit" kind="primary" disabled={!model.trim() || !canConfigure}>
						Use it
					</PnlButton>
				</form>
			)}
		</Section>
	);
}
