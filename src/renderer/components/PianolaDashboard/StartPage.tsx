/**
 * First-run StartPage: teach in 3 seconds by showing how Pianola handles a
 * routine question, let the user pick a plain-English preset, and launch in one click.
 */

import { useState } from 'react';
import { CheckCircle2, MessageSquare, ShieldAlert } from 'lucide-react';
import { NO_INSTRUCTIONS, STARTER_INSTRUCTIONS } from '../../../shared/pianola/turn/instructions';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { useSessionStore } from '../../stores/sessionStore';
import type { Theme } from '../../types';
import { Dot, FailureNotice, PnlButton } from './controls';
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
				<div className="pnl-card">
					<h3 className="mb-2">Choose agents to supervise</h3>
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
			</div>
		);

	const liveSummary =
		entries.length === 0
			? agents === 0
				? 'No agents are open yet. Pianola starts automatically as soon as you create one.'
				: `${agents === 1 ? '1 agent is' : `${agents} agents are`} open and ready to be supervised.`
			: entries.length === 1
				? `${first.name} is waiting for an answer right now.`
				: `${entries.length} agents are waiting for answers right now.`;

	return (
		<div className="pnl-start">
			<section className="pnl-start-hero" aria-label="Introduction">
				<span className="pnl-start-eyebrow">
					<Dot tone="on" />
					Pianola Autopilot
				</span>
				<h2 className="pnl-lead">Your agents ask questions. Pianola answers the routine ones.</h2>
				<p className="pnl-start-sub">{liveSummary}</p>

				<div className="pnl-demo mt-3" aria-label="How Pianola works">
					<div className="pnl-demo-step">
						<span className="pnl-demo-step-label">
							<MessageSquare className="w-3.5 h-3.5" aria-hidden="true" />
							1. Agent asks
						</span>
						<strong>"Tests pass. Should I commit this?"</strong>
						<span>Pianola reads the finished turn in the background.</span>
					</div>
					<div className="pnl-demo-step">
						<span className="pnl-demo-step-label">
							<CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
							2. Routine replies go out
						</span>
						<strong>"Yes, commit locally. Don't push."</strong>
						<span>Safe, reversible steps follow your plain-English rules.</span>
					</div>
					<div className="pnl-demo-step">
						<span className="pnl-demo-step-label">
							<ShieldAlert className="w-3.5 h-3.5" aria-hidden="true" />
							3. Risky calls pause
						</span>
						<strong>"Delete migrations or deploy?"</strong>
						<span>Irreversible actions always stop and wait in your inbox.</span>
					</div>
				</div>
			</section>

			{entries.length > 0 && (
				<section aria-label="Waiting right now">
					<div className="pnl-section-head">
						<h3>Waiting right now ({entries.length})</h3>
					</div>
					<ul className="pnl-only">
						{entries.slice(0, SHOWN).map((entry) => (
							<li key={entry.key}>
								<button
									type="button"
									className="pnl-line"
									data-tone="warn"
									disabled={!entry.agentId}
									onClick={() => entry.agentId && onOpen(entry.agentId, entry.tabId)}
								>
									<Dot tone="warn" />
									<strong>{entry.name}</strong>
									<span>{entry.line}</span>
								</button>
							</li>
						))}
						{entries.length > SHOWN && (
							<li className="pnl-meta px-2 py-1">and {entries.length - SHOWN} more waiting</li>
						)}
					</ul>
				</section>
			)}

			{supervisor.canConfigure ? (
				<form
					className="pnl-card"
					onSubmit={(event) => {
						event.preventDefault();
						void start({ drive: true, words });
					}}
				>
					<div className="mb-3">
						<h3>How should Pianola decide?</h3>
						<p className="pnl-meta mt-0.5">
							Pick a starting style or edit the rules in plain English.
						</p>
					</div>
					<PresetChips value={words} disabled={busy} onSelect={setWords} />
					<InstructionField
						label="How Pianola should decide"
						value={words}
						rows={6}
						disabled={busy}
						onChange={setWords}
					/>
					<details className="pnl-more mt-2">
						<summary>What these words allow & safety guards</summary>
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
					<div className="pnl-actions mt-4 pt-3 border-t border-[var(--pnl-line)]">
						<PnlButton type="submit" kind="primary" className="pnl-go" disabled={busy}>
							{busy
								? 'Starting...'
								: agents > 0
									? `Keep my ${agents} ${agents === 1 ? 'agent' : 'agents'} moving`
									: 'Keep my agents moving'}
						</PnlButton>
						<PnlButton disabled={busy} onClick={() => setPicking(true)}>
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
					<p className="pnl-meta mt-2">
						Applies to all agents, chats, and worktrees. You can exclude any agent or switch to
						Watch-only at any time.
					</p>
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
