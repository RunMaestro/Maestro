/** What is moving and what got finished: the quiet half of the page. */

import { useState } from 'react';
import { formatRelativeTime, formatTimestamp } from '../../../shared/formatters';
import { enqueuePromptForTab } from '../../services/queuedPrompt';
import { useSessionStore } from '../../stores/sessionStore';
import { useUIStore } from '../../stores/uiStore';
import { isImeComposing } from '../../utils/ime';
import { getActiveTab } from '../../utils/tabHelpers';
import { awaySentences, type AwaySummary } from './away';
import { ChangeAnswer } from './ChangeAnswer';
import { Notice, PnlButton, Section } from './controls';
import type { DecidedForYou, DrivingData, FinishedChat, MovingChat } from './driving';
import { clearAway } from './usePianolaFeed';

type Open = (agentId: string, tabId?: string) => void;

/** Rows before the rest waits behind one line. */
const SHOWN = 5;

export function Away({ away, onOpen }: { away: AwaySummary; onOpen: Open }) {
	return (
		<section className="pnl-away" aria-label="While you were away">
			<p>
				<span className="pnl-meta">
					While you were away, {formatTimestamp(away.from)} to {formatTimestamp(away.to)}.{' '}
				</span>
				{awaySentences(away).map(({ chats, text }, index) => (
					<span key={index}>
						{chats.map((chat, at) => (
							<span key={chat.tabId}>
								{at > 0 && (text.startsWith('and ') || at < chats.length - 1 ? ', ' : ' and ')}
								<button
									type="button"
									className="pnl-link"
									onClick={() => onOpen(chat.agentId, chat.tabId)}
								>
									{chat.name}
								</button>
							</span>
						))}{' '}
						{text}{' '}
					</span>
				))}
			</p>
			<PnlButton kind="quiet" onClick={clearAway}>
				Clear
			</PnlButton>
		</section>
	);
}

function describeMoving({ reading, told, steps }: MovingChat): string {
	if (reading) return 'Reading what it just said';
	if (!told) return 'Working';
	return `Told it: ${told.replace(/\s+/g, ' ')}${steps > 1 ? ` (${steps} steps so far)` : ''}`;
}

export function Moving({ chats: { moving }, onOpen }: { chats: DrivingData; onOpen: Open }) {
	const [all, setAll] = useState(false);
	if (moving.length === 0) return null;
	return (
		<Section title="Moving">
			<ul className="pnl-rows">
				{moving.slice(0, all ? undefined : SHOWN).map((chat) => (
					<li key={chat.tabId}>
						<button
							type="button"
							className="pnl-work"
							onClick={() => onOpen(chat.agentId, chat.tabId)}
						>
							<strong>{chat.agentName}</strong>
							<span>{chat.goal}</span>
							<small>{describeMoving(chat)}</small>
						</button>
					</li>
				))}
			</ul>
			{moving.length > SHOWN && (
				<PnlButton kind="quiet" onClick={() => setAll((value) => !value)}>
					{all ? 'Show fewer' : `${moving.length - SHOWN} more`}
				</PnlButton>
			)}
		</Section>
	);
}

/** One choice Pianola made. "Change" tells the agent, and Pianola the next time. */
function Decided({ choice, chat }: { choice: DecidedForYou; chat: FinishedChat }) {
	const [changing, setChanging] = useState(false);
	return (
		<div>
			<p>
				<span className="pnl-meta">Decided for you: </span>
				{choice.question} <span className="pnl-soft">{choice.changed ?? choice.took}</span>
				{choice.changed && <span className="pnl-meta"> Changed by you.</span>}
				{!changing && !choice.changed && (
					<>
						{' '}
						<button
							type="button"
							className="pnl-link"
							aria-label={`Change: ${choice.question}`}
							onClick={() => setChanging(true)}
						>
							Change
						</button>
					</>
				)}
			</p>
			{changing && (
				<ChangeAnswer
					id={choice.id}
					question={choice.question}
					tell={chat}
					onClose={() => setChanging(false)}
				/>
			)}
		</div>
	);
}

export function Finished({ chats: { finished }, onOpen }: { chats: DrivingData; onOpen: Open }) {
	const [all, setAll] = useState(false);
	if (finished.length === 0) return null;
	return (
		<Section title="Finished today">
			<ul className="pnl-rows">
				{finished.slice(0, all ? undefined : SHOWN).map((chat) => (
					<li key={chat.id}>
						<button
							type="button"
							className="pnl-work"
							title={chat.reason}
							onClick={() => onOpen(chat.agentId, chat.tabId)}
						>
							<strong>{chat.agentName}</strong>
							<span>{chat.goal}</span>
							<small>
								{chat.proof?.replace(/`/g, '') ??
									(chat.unchecked ? 'Done, no check on record' : 'Done, nothing to run')}
								, {formatRelativeTime(chat.at)}
							</small>
						</button>
						{chat.repaired && (
							<div className="pnl-decided">
								<p>
									<span className="pnl-meta">Repaired on the way: </span>
									{chat.repaired}
								</p>
							</div>
						)}
						{chat.decided.length > 0 && (
							<div className="pnl-decided" role="group" aria-label="Decided for you">
								{chat.decided.map((choice) => (
									<Decided key={choice.id} choice={choice} chat={chat} />
								))}
							</div>
						)}
					</li>
				))}
			</ul>
			{finished.length > SHOWN && (
				<PnlButton kind="quiet" onClick={() => setAll((value) => !value)}>
					{all ? 'Show fewer' : `${finished.length - SHOWN} more`}
				</PnlButton>
			)}
		</Section>
	);
}

/** Give Pianola an outcome. It goes to its own chat, which plans it, starts it and reports. */
export function OutcomeBox() {
	const [text, setText] = useState('');
	const [sent, setSent] = useState<'sent' | 'failed' | null>(null);
	const setPianolaView = useUIStore((store) => store.setPianolaView);
	const send = (): void => {
		const wanted = text.trim();
		const pianola = useSessionStore.getState().sessions.find((session) => session.isPianola);
		const tab = pianola && getActiveTab(pianola);
		if (!wanted) return;
		const taken =
			!!tab &&
			!!enqueuePromptForTab({
				sessionId: pianola.id,
				tabId: tab.id,
				text: `Get this done: ${wanted}`,
				typed: wanted,
				expandCommands: false,
			});
		setSent(taken ? 'sent' : 'failed');
		if (taken) setText('');
	};
	return (
		<form
			className="pnl-outcome"
			onSubmit={(event) => {
				event.preventDefault();
				send();
			}}
		>
			<div className="pnl-reply">
				<textarea
					className="pnl-field"
					rows={1}
					value={text}
					aria-label="What do you want done?"
					placeholder="What do you want done?"
					onChange={(event) => {
						setText(event.target.value);
						setSent(null);
					}}
					onKeyDown={(event) => {
						if (event.key !== 'Enter' || event.shiftKey || isImeComposing(event)) return;
						event.preventDefault();
						send();
					}}
				/>
				<PnlButton type="submit" kind="primary" disabled={!text.trim()}>
					Get it done
				</PnlButton>
			</div>
			{sent === 'sent' && (
				<p className="pnl-soft mt-2" role="status">
					Pianola plans it and starts.{' '}
					<button type="button" className="pnl-link" onClick={() => setPianolaView('chat')}>
						Watch it in the chat
					</button>
				</p>
			)}
			{sent === 'failed' && (
				<div className="mt-2">
					<Notice tone="error">Pianola's chat is closed. Open its Chat tab, then try again.</Notice>
				</div>
			)}
		</form>
	);
}
