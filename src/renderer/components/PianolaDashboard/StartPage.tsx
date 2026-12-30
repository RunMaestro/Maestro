/**
 * Before the button: what stands still in this Maestro right now, the words Pianola
 * would decide by, and one button. No agent has to be picked.
 */

import { useState } from 'react';
import { NO_INSTRUCTIONS, STARTER_INSTRUCTIONS } from '../../../shared/pianola/turn/instructions';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { useSessionStore } from '../../stores/sessionStore';
import type { Theme } from '../../types';
import { FailureNotice, PnlButton } from './controls';
import {
	AllowsNote,
	InstructionField,
	PresetChips,
	THE_RULE,
	type InstructionsState,
} from './Instructions';
import type { PianolaStatus } from './usePianolaFeed';
import type { PianolaSupervisorState } from './usePianolaSupervisor';
import { useKeepMoving } from './useKeepMoving';
import { WatchPicker, WebOwnerSteps } from './WatchPicker';

const SHOWN = 4;

export function StartPage({
	theme,
	status,
	supervisor,
	instructions,
	onOpen,
	onCancel,
}: {
	theme: Theme;
	status: PianolaStatus;
	supervisor: PianolaSupervisorState;
	instructions: InstructionsState;
	onOpen: (agentId: string, tabId?: string) => void;
	onCancel?: () => void;
}) {
	const { coverage, entries } = status;
	const pianola = useSessionStore((state) => state.sessions.find((session) => session.isPianola));
	const [words, setWords] = useState(instructions.saved?.everywhere ?? STARTER_INSTRUCTIONS);
	const [picking, setPicking] = useState(false);
	const { start, busy, refusal, blocking } = useKeepMoving(supervisor, instructions, onCancel);
	const agents = coverage.seen.size;
	const [first] = entries;

	if (picking)
		return (
			<div className="pnl-start">
				<h3 className="mb-1">Which agents?</h3>
				<WatchPicker
					theme={theme}
					supervisor={supervisor}
					drive
					onSaved={() => {
						setPicking(false);
						onCancel?.();
					}}
					onCancel={() => setPicking(false)}
				/>
			</div>
		);
	return (
		<div className="pnl-start">
			<section aria-label="Right now">
				<h2 className="pnl-lead">
					{entries.length === 0
						? agents === 0
							? 'No agents yet. Pianola starts with the first one you create.'
							: `Nothing stands still. ${agents === 1 ? 'Your agent is' : `All ${agents} agents are`} working or done.`
						: entries.length === 1
							? `${first.name} stands still and waits for you.`
							: `${entries.length} of your agents stand still and wait for you.`}
				</h2>
				{entries.length > 0 && (
					<ul className="pnl-rows">
						{entries.slice(0, SHOWN).map((entry) => (
							<li key={entry.key}>
								<button
									type="button"
									className="pnl-line"
									disabled={!entry.agentId}
									onClick={() => entry.agentId && onOpen(entry.agentId, entry.tabId)}
								>
									<strong>{entry.name}</strong>
									<span>{entry.line}</span>
								</button>
							</li>
						))}
						{entries.length > SHOWN && (
							<li className="pnl-meta py-2">and {entries.length - SHOWN} more</li>
						)}
					</ul>
				)}
			</section>

			{supervisor.canConfigure ? (
				<form
					onSubmit={(event) => {
						event.preventDefault();
						void start({ drive: true, words });
					}}
				>
					<label className="pnl-label" htmlFor="pnl-words">
						How Pianola should decide
					</label>
					<PresetChips value={words} disabled={busy} onSelect={setWords} />
					<InstructionField
						label="How Pianola should decide"
						value={words}
						rows={5}
						disabled={busy}
						onChange={setWords}
					/>
					<p className="pnl-meta mt-2">
						Pianola follows these words across all agents and asks you before irreversible steps.
					</p>
					<details className="pnl-more mt-2">
						<summary>What these words allow</summary>
						<p className="pnl-soft mt-2">
							{THE_RULE}
							{pianola &&
								` To decide, it lets ${supervisor.reader.name ?? getAgentDisplayName(pianola.toolType)} read the end of a turn.`}
						</p>
						<AllowsNote
							instructions={NO_INSTRUCTIONS}
							checking={false}
							words={words}
							saved={null}
						/>
					</details>
					<div className="pnl-actions mt-4">
						<PnlButton type="submit" kind="primary" className="pnl-go" disabled={busy}>
							{busy ? 'Starting' : 'Keep my agents moving'}
						</PnlButton>
						<PnlButton kind="quiet" disabled={busy} onClick={() => setPicking(true)}>
							Pick agents
						</PnlButton>
						<PnlButton kind="quiet" disabled={busy} onClick={() => void start({ drive: false })}>
							Only watch
						</PnlButton>
						{onCancel && (
							<PnlButton kind="quiet" disabled={busy} onClick={onCancel}>
								Cancel
							</PnlButton>
						)}
					</div>
					{refusal && (
						<div className="mt-3">
							<FailureNotice what="Not started" error={refusal} action={blocking} />
						</div>
					)}
				</form>
			) : (
				<WebOwnerSteps onCheck={supervisor.refresh} />
			)}
		</div>
	);
}
