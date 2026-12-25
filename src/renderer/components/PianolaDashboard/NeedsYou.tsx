/** Everything waiting on the user, answerable in place. */

import { useId, useRef, useState } from 'react';
import { ShieldAlert, ShieldQuestion } from 'lucide-react';
import { isAskToastTitle } from '../../../shared/pianola/ask-toast';
import { explainDecision } from '../../../shared/pianola/decision-explain';
import { highRiskEvidence } from '../../../shared/pianola/pianola-risk';
import { isDismissible } from '../../../shared/pianola/pianola-decision-lifecycle';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import type { PianolaRule } from '../../../shared/pianola/types';
import { ruleTitle } from './ruleText';
import { formatRelativeTime } from '../../../shared/formatters';
import { useAutosizeTextarea } from '../../hooks/ui/useAutosizeTextarea';
import { notifyCenterFlash } from '../../stores/centerFlashStore';
import { useNotificationStore } from '../../stores/notificationStore';
import { enqueuePromptForTab } from '../../services/queuedPrompt';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';
import { Notice, PnlButton, Section } from './controls';
import {
	countNeeds,
	type NeedsData,
	type OpenQuestion,
	type StoppedChat,
	type WaitingChat,
} from './needs';
import type { AskRow, StuckTaskRow } from './programs';
import { AskCard, StuckTaskCard } from './ProgramItems';
import { startManualReauth } from '../../stores/authOutageStore';
import { useModalStore } from '../../stores/modalStore';
import { isWebDesktop } from '../../utils/runtimeContext';
import { describeFailure } from './failure';
import { refreshPianolaFeed } from './usePianolaFeed';

const LIST_MARKER = /^\s*(?:[-*•]|\(?[\dA-Za-z][.)])\s+/;
/** Past this the message is folded; most asks are a few lines. */
const LONG_TEXT = 420;

/** A high-risk ask leaves a toast up until it is closed. Settling the ask closes it. */
function withdrawToast(tabId: string): void {
	const { toasts, removeToast } = useNotificationStore.getState();
	for (const toast of toasts)
		if (toast.tabId === tabId && isAskToastTitle(toast.title)) removeToast(toast.id);
}

/** Delivery refusals, in words that say what to do next. */
function explainRefusal(error: string): string {
	if (/no longer pending|no longer awaiting|already claimed|already on its way/i.test(error))
		return 'This question was already settled. Open the chat to see where it stands.';
	if (/changed|no longer matches|not eligible|selection|Scope/i.test(error))
		return 'The chat has moved on since this question. Open it to answer there.';
	return describeFailure('Not sent', error).message;
}

function QuestionCard({
	question,
	timesAsked,
	rule,
	onOpen,
	onMakeRule,
}: {
	question: OpenQuestion;
	/** The rule that sent this here, while it still exists. */
	rule?: PianolaRule;
	/** How often this same question came up in the recorded history. */
	timesAsked: number;
	onOpen: (agentId: string, tabId?: string) => void;
	onMakeRule: (record: PianolaDecisionRecord, answer: string) => void;
}) {
	const [answer, setAnswer] = useState('');
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [expanded, setExpanded] = useState(false);
	const fieldRef = useRef<HTMLTextAreaElement>(null);
	const textId = useId();
	useAutosizeTextarea({ textareaRef: fieldRef, value: answer, maxHeight: 160 });

	const resolve = async (
		resolution: { answer: string } | { dismiss: true },
		done: string
	): Promise<void> => {
		setBusy(true);
		setError(null);
		try {
			const result = await window.maestro.pianola.resolveDecision({
				decisionId: question.id,
				...resolution,
			});
			if (result.status === 'accepted') {
				notifyCenterFlash({ message: done, color: 'theme' });
				withdrawToast(question.tabId);
			} else setError(explainRefusal(result.error));
			await refreshPianolaFeed();
		} catch (cause) {
			setError(explainRefusal(ipcErrorMessage(cause)));
		} finally {
			setBusy(false);
		}
	};
	const send = (): void => {
		const text = answer.trim();
		if (!text || busy) return;
		const done = `Answer sent to ${question.agentName}`;
		if (question.reply === 'tracked') {
			void resolve({ answer: text }, done);
			return;
		}
		const { agentId, tabId } = question;
		if (enqueuePromptForTab({ sessionId: agentId, tabId, text, expandCommands: true })) {
			notifyCenterFlash({ message: done, color: 'theme' });
			withdrawToast(tabId);
		} else setError('Not sent: that chat is closed.');
	};

	const mention = question.highRisk ? highRiskEvidence(question.text) : null;
	const { why, outcome } = explainDecision(question.record, rule && ruleTitle(rule));
	// An option that is a button below does not need its list line as well.
	const body =
		question.reply === 'chat'
			? question.text
			: question.text
					.split('\n')
					.filter((line) => !question.options.includes(line.replace(LIST_MARKER, '').trim()))
					.join('\n')
					.trimEnd();
	const long = body.length > LONG_TEXT;
	const Icon = question.highRisk ? ShieldAlert : ShieldQuestion;

	return (
		<article className="pnl-card" aria-labelledby={textId}>
			<div className="pnl-card-head">
				<strong>{question.agentName}</strong>
				{question.chatName && <span className="pnl-meta pnl-truncate">{question.chatName}</span>}
				<span className="pnl-meta">{formatRelativeTime(question.since)}</span>
			</div>
			{long && question.ask && (
				<p id={textId} className="pnl-ask">
					{question.ask}
				</p>
			)}
			<div
				id={long && question.ask ? undefined : textId}
				className="pnl-quote"
				data-clamped={(long && !expanded) || undefined}
			>
				{body}
			</div>
			{long && (
				<PnlButton kind="quiet" onClick={() => setExpanded((value) => !value)}>
					{expanded ? 'Show less' : 'Show all of it'}
				</PnlButton>
			)}
			<div className="pnl-why" data-tone={question.highRisk ? 'bad' : 'warn'}>
				<Icon className="w-3.5 h-3.5" aria-hidden="true" />
				<span>
					{question.highRisk
						? mention
							? `High risk, because it mentions "${mention}". These always come to you.`
							: 'High risk, because of something earlier in this turn. These always come to you.'
						: why}
					{timesAsked > 1 && ` Asked ${timesAsked} times so far.`}
				</span>
			</div>
			{question.reply !== 'chat' ? (
				<>
					{question.options.length > 0 && (
						<div className="pnl-options" role="group" aria-label="Offered answers">
							{question.options.map((option) => (
								<PnlButton
									key={option}
									aria-pressed={answer === option}
									title={option}
									onClick={() => {
										setAnswer(option);
										fieldRef.current?.focus();
									}}
								>
									<span className="pnl-truncate">{option}</span>
								</PnlButton>
							))}
						</div>
					)}
					<form
						className="pnl-reply"
						onSubmit={(event) => {
							event.preventDefault();
							send();
						}}
					>
						<textarea
							ref={fieldRef}
							rows={1}
							className="pnl-field"
							value={answer}
							maxLength={8000}
							disabled={busy}
							aria-label={`Answer ${question.agentName}`}
							placeholder={`Answer ${question.agentName}`}
							onChange={(event) => setAnswer(event.target.value)}
							onKeyDown={(event) => {
								if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
									event.preventDefault();
									send();
								}
							}}
						/>
						<PnlButton type="submit" kind="primary" disabled={busy || !answer.trim()}>
							{busy ? 'Sending' : 'Send'}
						</PnlButton>
					</form>
				</>
			) : (
				outcome !== 'unconfirmed' && <p className="pnl-why">Answer this one in its chat.</p>
			)}
			{error && (
				<div className="mt-3">
					<Notice tone="error">{error}</Notice>
				</div>
			)}
			<div className="pnl-card-foot">
				<PnlButton kind="quiet" onClick={() => onOpen(question.agentId, question.tabId)}>
					Open chat
				</PnlButton>
				{!question.highRisk && (
					<PnlButton
						kind="quiet"
						title="Write a rule so Pianola answers this next time"
						onClick={() => onMakeRule(question.record, answer.trim())}
					>
						Make a rule
					</PnlButton>
				)}
				{isDismissible(question.record) && (
					<PnlButton
						kind="quiet"
						disabled={busy}
						title="Close this question without replying"
						onClick={() => void resolve({ dismiss: true }, 'Question dismissed')}
					>
						Dismiss
					</PnlButton>
				)}
			</div>
		</article>
	);
}

/** An agent whose last turn failed: what stopped it, and the way back. */
function StoppedCard({
	chat,
	onOpen,
}: {
	chat: StoppedChat;
	onOpen: (agentId: string, tabId?: string) => void;
}) {
	const textId = useId();
	const where = isWebDesktop() ? ' in the desktop app' : '';
	return (
		<article className="pnl-card" aria-labelledby={textId}>
			<div className="pnl-card-head">
				<strong>{chat.agentName}</strong>
				<span className="pnl-meta">{chat.signedOut ? 'Signed out' : 'Stopped on an error'}</span>
				<span className="pnl-meta">{formatRelativeTime(chat.since)}</span>
			</div>
			<div id={textId} className="pnl-quote">
				{!chat.signedOut
					? chat.text
					: chat.judges
						? `${chat.provider} is signed out, so ${chat.agentName} cannot judge questions. They come to you until you sign in again${where}.`
						: `${chat.provider} is signed out, so this agent cannot work. Sign in again${where}, then repeat your last message.`}
				{!chat.signedOut && chat.judges && ' Questions it would judge come to you.'}
			</div>
			<div className="pnl-card-foot">
				{chat.signedOut && !isWebDesktop() && (
					<PnlButton
						onClick={() => {
							const { providerKey } = startManualReauth(chat.agentId);
							if (providerKey)
								useModalStore.getState().openModal('reauth', { providerKey, startLogin: true });
						}}
					>
						Sign in to {chat.provider}
					</PnlButton>
				)}
				<PnlButton kind="quiet" onClick={() => onOpen(chat.agentId, chat.tabId)}>
					Open chat
				</PnlButton>
			</div>
		</article>
	);
}

function ChatRow({
	chat,
	onOpen,
}: {
	chat: WaitingChat;
	onOpen: (agentId: string, tabId?: string) => void;
}) {
	return (
		<li>
			<button
				type="button"
				className="pnl-agent card-button"
				onClick={() => onOpen(chat.agentId, chat.tabId)}
			>
				<span className="pnl-dot" data-tone="warn" aria-hidden="true" />
				<span className="min-w-0">
					<span className="block font-medium pnl-truncate">{chat.agentName}</span>
					<span className="block pnl-meta pnl-truncate">{chat.text}</span>
				</span>
				<span className="pnl-meta">Open chat</span>
			</button>
		</li>
	);
}

export function NeedsYou({
	needs,
	incomplete,
	asks,
	stuckTasks,
	decisions,
	rules,
	onOpen,
	onMakeRule,
}: {
	needs: NeedsData;
	/** A read failed, so an empty list proves nothing. */
	incomplete: boolean;
	asks: AskRow[];
	stuckTasks: StuckTaskRow[];
	decisions: readonly PianolaDecisionRecord[];
	rules: readonly PianolaRule[];
	onOpen: (agentId: string, tabId?: string) => void;
	onMakeRule: (record: PianolaDecisionRecord, answer: string) => void;
}) {
	const { questions, prompts, stopped, earlier } = needs;
	const open = countNeeds(needs) + asks.length + stuckTasks.length;
	return (
		<div>
			<Section title="Needs you">
				{open === 0 ? (
					<p className="pnl-soft">
						{incomplete
							? 'Pianola cannot tell whether an agent is waiting. Check your chats until this is fixed.'
							: 'Nothing is waiting. When a watched agent stops to ask you something, the question shows up here and you can answer it in place.'}
					</p>
				) : (
					<div className="pnl-stack">
						{stopped.map((chat) => (
							<StoppedCard key={chat.agentId} chat={chat} onOpen={onOpen} />
						))}
						{asks.map((ask) => (
							<AskCard key={ask.id} ask={ask} />
						))}
						{questions.map((question) => (
							<QuestionCard
								key={question.id}
								question={question}
								rule={rules.find((rule) => rule.id === question.record.decision.matchedRuleId)}
								timesAsked={
									decisions.filter(
										(record) =>
											!record.dryRun &&
											record.classification.topic === question.record.classification.topic
									).length
								}
								onOpen={onOpen}
								onMakeRule={onMakeRule}
							/>
						))}
						{stuckTasks.map((task) => (
							<StuckTaskCard key={task.key} task={task} />
						))}
						{prompts.length > 0 && (
							<ul className="pnl-rows">
								{prompts.map((chat) => (
									<ChatRow key={chat.agentId} chat={chat} onOpen={onOpen} />
								))}
							</ul>
						)}
					</div>
				)}
			</Section>
			{earlier.length > 0 && (
				<Section title="Asked while Pianola was not watching">
					<p className="pnl-soft mb-1">
						Pianola does not pick up old questions. Answer these in their chats.
					</p>
					<ul className="pnl-rows">
						{earlier.map((chat) => (
							<ChatRow key={`${chat.agentId}:${chat.tabId}`} chat={chat} onOpen={onOpen} />
						))}
					</ul>
				</Section>
			)}
		</div>
	);
}
