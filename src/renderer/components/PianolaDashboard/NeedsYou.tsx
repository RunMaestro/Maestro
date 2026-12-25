/** Everything waiting on the user, answerable in place. */

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import {
	AlertTriangle,
	HelpCircle,
	KeyRound,
	MailWarning,
	ShieldAlert,
	ShieldQuestion,
} from 'lucide-react';
import { explainDecision } from '../../../shared/pianola/decision-explain';
import { isDismissible } from '../../../shared/pianola/pianola-decision-lifecycle';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import type { PianolaRule } from '../../../shared/pianola/types';
import { ruleTitle } from './ruleText';
import { formatRelativeTime } from '../../../shared/formatters';
import { useAutosizeTextarea } from '../../hooks/ui/useAutosizeTextarea';
import { notifyCenterFlash } from '../../stores/centerFlashStore';
import { useNotificationStore } from '../../stores/notificationStore';
import { enqueuePromptForTab } from '../../services/queuedPrompt';
import { isImeComposing } from '../../utils/ime';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';
import { ConfirmRow, FailureNotice, Kind, Notice, PnlButton, Section } from './controls';
import type {
	EarlierReply,
	NeedsData,
	OpenQuestion,
	Stoppage,
	UnaccountedQuestion,
	WaitingChat,
} from './needs';
import type { AskRow, StuckTaskRow } from './programs';
import { AskCard, StuckTaskCard, usePianolaAction } from './ProgramItems';
import { explainHighRisk } from './riskText';
import { startManualReauth } from '../../stores/authOutageStore';
import { useModalStore } from '../../stores/modalStore';
import { isWebDesktop } from '../../utils/runtimeContext';
import { describeFailure } from './failure';
import { refreshPianolaFeed } from './usePianolaFeed';

const LIST_MARKER = /^\s*(?:[-*•]|\(?[\dA-Za-z][.)])\s+/;
/** Past this the message is folded; most questions are a few lines. */
const LONG_TEXT = 420;

/** Toasts about a chat are done once the user acts on its question, and would cover the rule editor. */
function withdrawToasts(tabId: string): void {
	const { toasts, removeToast } = useNotificationStore.getState();
	for (const toast of toasts) if (toast.tabId === tabId) removeToast(toast.id);
}

/** Delivery refusals, in words that say what to do next. */
function explainRefusal(error: string): string {
	if (/no longer pending|no longer awaiting|already claimed|already on its way/i.test(error))
		return 'This question was already settled. Open the chat to see where it stands.';
	if (/changed|no longer matches|not eligible|selection|Scope/i.test(error))
		return 'The chat has moved on since this question. Open it to answer there.';
	return describeFailure('Not sent', error).message;
}

/** The recorded reason of a refused delivery, in the user's words. */
function describeCause(cause: string | undefined): string {
	if (!cause) return 'The reason was not recorded.';
	if (/renderer refused|busy|unavailable|held/i.test(cause))
		return 'The app could not hand it to the chat at that moment.';
	if (/changed|no longer|closed|revoked/i.test(cause))
		return 'The chat or the rule changed while it was on its way.';
	if (/disabled|switched off|PianolaDisabled/i.test(cause)) return 'Pianola was being turned off.';
	return `Maestro reported: ${cause}`;
}

/** What became of the reply on record: sent and lost, or sent and unconfirmed. */
function describeEarlierReply(
	{ text, from, fate, cause }: EarlierReply,
	rule?: PianolaRule
): string {
	const who =
		from === 'you'
			? 'Your answer'
			: from === 'judge'
				? 'The judged answer'
				: rule
					? `The answer from your rule "${ruleTitle(rule)}"`
					: 'The answer from a rule';
	return fate === 'refused'
		? `${who}, "${text}", did not reach the agent. ${describeCause(cause)}`
		: `${who} may or may not have arrived: "${text}". Read the chat before you reply, so the agent does not get it twice.`;
}

function QuestionCard({
	question,
	timesAsked,
	rule,
	focused,
	onOpen,
	onMakeRule,
	onEditRule,
}: {
	question: OpenQuestion;
	/** The rule that sent this here, while it still exists. */
	rule?: PianolaRule;
	/** How often this same question came up in the recorded history. */
	timesAsked: number;
	/** The user came here for this card. */
	focused: boolean;
	onOpen: (agentId: string, tabId?: string) => void;
	onMakeRule: (record: PianolaDecisionRecord, answer: string) => void;
	onEditRule: (rule: PianolaRule) => void;
}) {
	const [answer, setAnswer] = useState('');
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [expanded, setExpanded] = useState(false);
	const [dismissing, setDismissing] = useState(false);
	const cardRef = useRef<HTMLElement>(null);
	const fieldRef = useRef<HTMLTextAreaElement>(null);
	const textId = useId();
	useAutosizeTextarea({ textareaRef: fieldRef, value: answer, maxHeight: 160 });
	useEffect(() => {
		if (!focused) return;
		cardRef.current?.scrollIntoView({ block: 'center' });
		cardRef.current?.focus();
	}, [focused]);

	const { highRisk, earlierReply } = question;
	// "Send again" is the quick reply when there is one to repeat.
	const choices = earlierReply?.fate === 'refused' ? [] : question.choices;
	const risky = choices.some((choice) => choice.risky && choice.text === answer.trim());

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
				withdrawToasts(question.tabId);
			} else setError(explainRefusal(result.error));
			await refreshPianolaFeed();
		} catch (cause) {
			setError(explainRefusal(ipcErrorMessage(cause)));
		} finally {
			setBusy(false);
		}
	};
	const send = (raw: string): void => {
		const text = raw.trim();
		if (!text || busy) return;
		const done = `Answer sent to ${question.agentName}`;
		if (question.reply === 'tracked') {
			void resolve({ answer: text }, done);
			return;
		}
		const { agentId, tabId } = question;
		if (enqueuePromptForTab({ sessionId: agentId, tabId, text, expandCommands: true })) {
			notifyCenterFlash({ message: done, color: 'theme' });
			withdrawToasts(tabId);
		} else setError('Not sent: that chat is closed.');
	};

	const { why } = explainDecision(question.record, rule && ruleTitle(rule));
	// An option that is a button below does not need its list line as well.
	const body =
		question.reply === 'chat'
			? question.text
			: question.text
					.split('\n')
					.filter(
						(line) =>
							!choices.some((choice) => choice.text === line.replace(LIST_MARKER, '').trim())
					)
					.join('\n')
					.trimEnd();
	const long = body.length > LONG_TEXT;

	return (
		<article ref={cardRef} tabIndex={-1} className="pnl-card" aria-labelledby={textId}>
			<div className="pnl-card-head">
				{highRisk ? (
					<Kind tone="bad" icon={ShieldAlert}>
						High risk
					</Kind>
				) : earlierReply?.fate === 'refused' ? (
					<Kind tone="bad" icon={MailWarning}>
						Not delivered
					</Kind>
				) : (
					<Kind tone="warn" icon={HelpCircle}>
						Question
					</Kind>
				)}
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
			{earlierReply && (
				<div className="mt-3">
					<Notice
						tone="warning"
						action={
							// Only a reply that certainly did not arrive may go out again, and only by hand.
							earlierReply.fate === 'refused' &&
							question.reply !== 'chat' && (
								<PnlButton disabled={busy} onClick={() => send(earlierReply.text)}>
									Send again
								</PnlButton>
							)
						}
					>
						{describeEarlierReply(earlierReply, rule)}
						{earlierReply.fate === 'refused' && (
							<p className="mt-1">
								{question.stillAsks
									? 'This chat has not moved on. It still waits for an answer.'
									: 'Open the chat first to see whether it still waits.'}
								{question.stillAsks &&
									question.busyElsewhere &&
									` ${question.agentName} is working in another chat, so a reply goes out when that is done.`}
							</p>
						)}
					</Notice>
				</div>
			)}
			{(highRisk || !earlierReply) && (
				<div className="pnl-why" data-tone={highRisk ? 'bad' : 'warn'}>
					{!highRisk && <ShieldQuestion className="w-3.5 h-3.5" aria-hidden="true" />}
					<span>
						{highRisk ? explainHighRisk(question.text) : why}
						{timesAsked > 1 && ` Asked ${timesAsked} times so far.`}
					</span>
				</div>
			)}
			{question.reply !== 'chat' ? (
				<>
					{choices.length > 0 && (
						<div className="pnl-options" role="group" aria-label="Quick replies">
							{choices.map((choice) => (
								<PnlButton
									key={choice.text}
									kind={choice.risky && 'danger'}
									aria-pressed={answer === choice.text}
									title={choice.text}
									onClick={() => {
										setAnswer(choice.text);
										// A high-risk reply leaves by its own button, never by an Enter
										// that happens to land in the field.
										if (!highRisk) fieldRef.current?.focus();
									}}
								>
									<span className="pnl-truncate">{choice.text}</span>
								</PnlButton>
							))}
						</div>
					)}
					<form
						className="pnl-reply"
						onSubmit={(event) => {
							event.preventDefault();
							send(answer);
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
								if (
									event.key === 'Enter' &&
									!highRisk &&
									!event.shiftKey &&
									!isImeComposing(event)
								) {
									event.preventDefault();
									send(answer);
								}
							}}
						/>
						<PnlButton
							type="submit"
							kind={risky ? 'danger-solid' : 'primary'}
							disabled={busy || !answer.trim()}
						>
							{busy ? 'Sending' : risky ? 'Send yes' : 'Send'}
						</PnlButton>
					</form>
				</>
			) : (
				earlierReply?.fate !== 'uncertain' && (
					<p className="pnl-why">
						{question.agentName} is holding for this reply, so answer it in its chat.
					</p>
				)
			)}
			{error && (
				<div className="mt-3">
					<Notice tone="error">{error}</Notice>
				</div>
			)}
			{dismissing ? (
				<ConfirmRow
					confirm="Dismiss it"
					cancel="Keep it here"
					busy={busy}
					onConfirm={() => void resolve({ dismiss: true }, 'Question dismissed. Nothing was sent.')}
					onCancel={() => setDismissing(false)}
				>
					Nothing is sent. {question.agentName} keeps waiting for an answer.
				</ConfirmRow>
			) : (
				<div className="pnl-card-foot">
					<PnlButton kind="quiet" onClick={() => onOpen(question.agentId, question.tabId)}>
						Open chat
					</PnlButton>
					{rule && (
						<PnlButton kind="quiet" onClick={() => onEditRule(rule)}>
							Open the rule
						</PnlButton>
					)}
					{!highRisk && !rule && (
						<PnlButton
							kind="quiet"
							title="Write a rule so Pianola answers this next time"
							onClick={() => {
								withdrawToasts(question.tabId);
								onMakeRule(question.record, answer.trim());
							}}
						>
							Make a rule
						</PnlButton>
					)}
					{isDismissible(question.record) && (
						<PnlButton
							kind="quiet"
							title="Close this without a reply. The agent keeps waiting."
							onClick={() => setDismissing(true)}
						>
							Dismiss
						</PnlButton>
					)}
				</div>
			)}
		</article>
	);
}

const nameList = (names: readonly string[]): string =>
	names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

/** One thing that stops one or more agents: a sign-in they share, or a failed turn. */
function StoppedCard({
	stoppage: { chats },
	onOpen,
}: {
	stoppage: Stoppage;
	onOpen: (agentId: string, tabId?: string) => void;
}) {
	const textId = useId();
	const [first] = chats;
	const judges = chats.some((chat) => chat.judges);
	const idle = chats.filter((chat) => !chat.judges).map((chat) => chat.agentName);
	const lines: string[] = [];
	if (first.signedOut) {
		if (idle.length > 0)
			lines.push(
				`${nameList(idle)} cannot work until you sign in again${isWebDesktop() ? ' in the desktop app' : ''}. Then repeat the last message there.`
			);
	} else lines.push(first.text);
	if (judges)
		lines.push(
			'Nothing is judged meanwhile. Your rules still answer, and every other question comes to you.'
		);
	return (
		<article className="pnl-card" aria-labelledby={textId}>
			<div className="pnl-card-head">
				<Kind tone="bad" icon={first.signedOut ? KeyRound : AlertTriangle}>
					{first.signedOut ? 'Signed out' : 'Stopped'}
				</Kind>
				<strong>{first.signedOut ? first.provider : first.agentName}</strong>
				<span className="pnl-meta">{formatRelativeTime(first.since)}</span>
			</div>
			<div id={textId} className="pnl-quote">
				{lines.join(' ')}
			</div>
			<div className="pnl-actions mt-3">
				{first.signedOut && !isWebDesktop() && (
					<PnlButton
						kind="primary"
						onClick={() => {
							const { providerKey } = startManualReauth(first.agentId);
							if (providerKey)
								useModalStore.getState().openModal('reauth', { providerKey, startLogin: true });
						}}
					>
						Sign in to {first.provider}
					</PnlButton>
				)}
				{chats.map((chat) => (
					<PnlButton
						key={chat.agentId}
						kind="quiet"
						onClick={() => onOpen(chat.agentId, chat.tabId)}
					>
						{chats.length > 1 ? `Open ${chat.agentName}` : 'Open chat'}
					</PnlButton>
				))}
			</div>
		</article>
	);
}

/** A risky question that ended without an answer anybody can see. It asks to be looked at, not answered. */
function UnaccountedCard({
	question: { id, agentId, tabId, agentName, text, since },
	onOpen,
}: {
	question: UnaccountedQuestion;
	onOpen: (agentId: string, tabId?: string) => void;
}) {
	const { busy, error, run } = usePianolaAction();
	const textId = useId();
	return (
		<article className="pnl-card" aria-labelledby={textId}>
			<div className="pnl-card-head">
				<Kind tone="bad" icon={ShieldAlert}>
					Check what happened
				</Kind>
				<strong>{agentName}</strong>
				<span className="pnl-meta">{formatRelativeTime(since)}</span>
			</div>
			<div id={textId} className="pnl-quote">
				{text}
			</div>
			<p className="pnl-soft mt-2">
				High risk, and no answer is on record. The chat may have gone on without one. Pianola sends
				nothing here.
			</p>
			<div className="pnl-actions mt-3">
				<PnlButton onClick={() => onOpen(agentId, tabId)}>Open chat</PnlButton>
				<PnlButton
					kind="quiet"
					disabled={busy}
					title="You looked into it. It stays in History as closed by you."
					onClick={() =>
						void run(async () => {
							const result = await window.maestro.pianola.resolveDecision({
								decisionId: id,
								dismiss: true,
							});
							if (result.status !== 'accepted') throw new Error(result.error);
						})
					}
				>
					Dismiss
				</PnlButton>
			</div>
			{error && (
				<div className="mt-3">
					<FailureNotice what="Not dismissed" error={error} />
				</div>
			)}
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
	count,
	idleText,
	asks,
	stuckTasks,
	approval,
	decisions,
	rules,
	focusId,
	onOpen,
	onMakeRule,
	onEditRule,
}: {
	needs: NeedsData;
	/** How many cards there are, the number every other surface shows. */
	count: number;
	/** What an empty list means in the present state. */
	idleText: string;
	asks: AskRow[];
	stuckTasks: StuckTaskRow[];
	/** The card that asks for a new approval of changed rules. */
	approval?: ReactNode;
	decisions: readonly PianolaDecisionRecord[];
	rules: readonly PianolaRule[];
	/** The question the user came here to answer. */
	focusId?: string;
	onOpen: (agentId: string, tabId?: string) => void;
	onMakeRule: (record: PianolaDecisionRecord, answer: string) => void;
	onEditRule: (rule: PianolaRule) => void;
}) {
	const { questions, unaccounted, prompts, stopped, earlier } = needs;
	const card = (question: OpenQuestion): ReactNode => (
		<QuestionCard
			key={question.id}
			question={question}
			focused={question.id === focusId}
			rule={rules.find((rule) => rule.id === question.record.decision.matchedRuleId)}
			timesAsked={
				decisions.filter(
					(record) =>
						!record.dryRun && record.classification.topic === question.record.classification.topic
				).length
			}
			onOpen={onOpen}
			onMakeRule={onMakeRule}
			onEditRule={onEditRule}
		/>
	);
	return (
		<div>
			<Section title="Needs you">
				{count === 0 ? (
					<p className="pnl-soft">{idleText}</p>
				) : (
					<div className="pnl-stack">
						{questions.filter((question) => question.highRisk).map(card)}
						{unaccounted.map((question) => (
							<UnaccountedCard key={question.id} question={question} onOpen={onOpen} />
						))}
						{stopped.map((stoppage) => (
							<StoppedCard key={stoppage.key} stoppage={stoppage} onOpen={onOpen} />
						))}
						{asks.map((ask) => (
							<AskCard key={ask.id} ask={ask} onOpen={onOpen} />
						))}
						{questions.filter((question) => !question.highRisk).map(card)}
						{approval}
						{stuckTasks.map((task) => (
							<StuckTaskCard key={task.key} task={task} onOpen={onOpen} />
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
