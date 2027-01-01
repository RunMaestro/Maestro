/** Everything waiting on the user, answerable in place. */

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
	AlertTriangle,
	ChevronRight,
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
import { useEventListener } from '../../hooks/utils/useEventListener';
import { canonicalJson } from '../../../shared/canonicalJson';
import { formatRelativeTime } from '../../../shared/formatters';
import { useAutosizeTextarea } from '../../hooks/ui/useAutosizeTextarea';
import { notifyCenterFlash } from '../../stores/centerFlashStore';
import { useNotificationStore } from '../../stores/notificationStore';
import { enqueuePromptForTab } from '../../services/queuedPrompt';
import { isImeComposing } from '../../utils/ime';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';
import { ConfirmRow, Dot, FailureNotice, Kind, Notice, PnlButton, Section } from './controls';
import type { Theme } from '../../types';
import type { BriefingEntry } from './briefing';
import type {
	EarlierReply,
	OpenQuestion,
	Stoppage,
	UnaccountedQuestion,
	WaitingChat,
} from './needs';
import { AskCard, StuckTaskCard, usePianolaAction } from './ProgramItems';
import { explainHighRisk } from './riskText';
import { startManualReauth } from '../../stores/authOutageStore';
import { useModalStore } from '../../stores/modalStore';
import { isWebDesktop } from '../../utils/runtimeContext';
import { describeFailure } from './failure';
import { changePianolaAttention, refreshPianolaFeed } from './usePianolaFeed';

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
		if (
			enqueuePromptForTab({ sessionId: agentId, tabId, text, typed: text, expandCommands: true })
		) {
			notifyCenterFlash({ message: done, color: 'theme' });
			withdrawToasts(tabId);
		} else setError('Not sent: that chat is closed.');
	};

	const why = question.unrecorded
		? 'Asked before Autopilot started.'
		: (question.record.drive?.reason ??
			explainDecision(question.record, rule && ruleTitle(rule)).why);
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
		<article
			ref={cardRef}
			tabIndex={-1}
			className="pnl-card"
			data-severity={highRisk || earlierReply?.fate === 'refused' ? 'bad' : 'warn'}
			aria-labelledby={textId}
		>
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
						{question.record.drive?.stuck
							? 'Needs unblock'
							: question.record.classification.kind === 'none'
								? 'Needs decision'
								: 'Question'}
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
			<div className="pnl-well">
				<div
					id={long && question.ask ? undefined : textId}
					className="pnl-quote"
					data-clamped={(long && !expanded) || undefined}
				>
					{body}
				</div>
				{long && (
					<PnlButton
						kind="quiet"
						className="mt-1 -ml-2"
						onClick={() => setExpanded((value) => !value)}
					>
						{expanded ? 'Show less' : 'Show full message'}
					</PnlButton>
				)}
			</div>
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
						{highRisk && !question.record.drive ? explainHighRisk(question.text) : why}
						{timesAsked > 1 && !question.record.drive && ` Asked ${timesAsked} times so far.`}
					</span>
				</div>
			)}
			{question.reply !== 'chat' ? (
				<>
					{choices.length > 0 && (
						<div className="pnl-options" role="group" aria-label="Quick replies">
							{choices.map((choice, idx) => {
								const instantSafe = !highRisk && !choice.risky;
								return (
									<PnlButton
										key={choice.text}
										kind={
											choice.risky ? 'danger' : instantSafe && idx === 0 ? 'primary' : undefined
										}
										disabled={busy}
										aria-pressed={answer === choice.text}
										title={
											instantSafe
												? `Send immediately: ${choice.text}`
												: `Select to confirm before sending: ${choice.text}`
										}
										onClick={() => {
											if (instantSafe) {
												send(choice.text);
												return;
											}
											setAnswer(choice.text);
											// A high-risk reply leaves by its own button, never by an Enter
											// that happens to land in the field.
											if (!highRisk) fieldRef.current?.focus();
										}}
									>
										<span className="pnl-truncate">{choice.text}</span>
									</PnlButton>
								);
							})}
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
					onConfirm={() =>
						question.unrecorded
							? void changePianolaAttention({ dismiss: question.id })
							: void resolve({ dismiss: true }, 'Question dismissed. Nothing was sent.')
					}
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
					{(question.unrecorded || isDismissible(question.record)) && (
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
	stoppage: { key, chats },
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
		<article className="pnl-card" data-severity="bad" aria-labelledby={textId}>
			<div className="pnl-card-head">
				<Kind tone="bad" icon={first.signedOut ? KeyRound : AlertTriangle}>
					{first.signedOut ? 'Signed out' : 'Stopped'}
				</Kind>
				<strong>{first.signedOut ? first.provider : first.agentName}</strong>
				<span className="pnl-meta">{formatRelativeTime(first.since)}</span>
			</div>
			<div id={textId} className="pnl-well pnl-quote">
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
				<PnlButton
					kind="quiet"
					onClick={() =>
						void changePianolaAttention({
							dismiss: `stopped:${key}:${first.since}`,
						})
					}
				>
					Dismiss
				</PnlButton>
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
		<article className="pnl-card" data-severity="bad" aria-labelledby={textId}>
			<div className="pnl-card-head">
				<Kind tone="bad" icon={ShieldAlert}>
					Verify high-risk turn
				</Kind>
				<strong>{agentName}</strong>
				<span className="pnl-meta">{formatRelativeTime(since)}</span>
			</div>
			<div id={textId} className="pnl-well pnl-quote">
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

/** A permission or a question that only the agent's own chat can take. */
function PromptCard({
	prompt,
	onOpen,
}: {
	prompt: WaitingChat;
	onOpen: (agentId: string, tabId?: string) => void;
}) {
	return (
		<article className="pnl-card" data-severity="warn">
			<div className="pnl-card-head">
				<Kind tone="warn" icon={HelpCircle}>
					Answer in agent chat
				</Kind>
				<strong>{prompt.agentName}</strong>
			</div>
			<div className="pnl-well pnl-quote">{prompt.text}</div>
			<div className="pnl-actions mt-3">
				<PnlButton kind="primary" onClick={() => onOpen(prompt.agentId, prompt.tabId)}>
					Open chat
				</PnlButton>
				<PnlButton
					kind="quiet"
					onClick={() => void changePianolaAttention({ dismiss: prompt.key })}
				>
					Dismiss
				</PnlButton>
			</div>
		</article>
	);
}

/**
 * What only the person can do. The first one is open, the others are a line each, so
 * the whole list fits the eye.
 */
export function NeedsYou({
	theme,
	entries,
	approval,
	decisions,
	rules,
	focusId,
	onOpen,
	onMakeRule,
	onEditRule,
}: {
	theme: Theme;
	entries: readonly BriefingEntry[];
	/** The card that asks for a new approval of changed rules. */
	approval: ReactNode;
	decisions: readonly PianolaDecisionRecord[];
	rules: readonly PianolaRule[];
	/** The question the user came here to answer. */
	focusId?: string;
	onOpen: (agentId: string, tabId?: string) => void;
	onMakeRule: (record: PianolaDecisionRecord, answer: string) => void;
	onEditRule: (rule: PianolaRule) => void;
}) {
	const [chosen, setChosen] = useState<string>();
	const wanted = chosen ?? focusId;
	const open = entries.some((entry) => entry.key === wanted) ? wanted : entries[0]?.key;
	const itemRefs = useRef<Map<string, HTMLLIElement>>(new Map());
	const pendingFocusKeyRef = useRef<string | null>(null);
	const selectEntry = (key: string): void => {
		pendingFocusKeyRef.current = key;
		setChosen(key);
	};
	useEffect(() => {
		if (!open || pendingFocusKeyRef.current !== open) return;
		pendingFocusKeyRef.current = null;
		itemRefs.current.get(open)?.focus();
	}, [open]);

	const handleInboxKey = (
		key: string,
		target: EventTarget | null,
		metaOrCtrlOrAlt: boolean,
		preventDefault: () => void
	): void => {
		if (entries.length === 0 || metaOrCtrlOrAlt) return;
		const el = target as HTMLElement | null;
		const tag = el?.tagName;
		if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) return;
		if (el?.closest('[role="dialog"], [aria-modal="true"]')) return;
		const idx = Math.max(
			0,
			entries.findIndex((entry) => entry.key === open)
		);
		if (key === 'j' || key === 'ArrowDown') {
			preventDefault();
			const next = entries[(idx + 1) % entries.length];
			if (next) selectEntry(next.key);
		} else if (key === 'k' || key === 'ArrowUp') {
			preventDefault();
			const prev = entries[(idx - 1 + entries.length) % entries.length];
			if (prev) selectEntry(prev.key);
		} else if (key === 'o') {
			const active = entries[idx];
			if (active?.agentId) {
				preventDefault();
				onOpen(active.agentId, active.tabId);
			}
		}
	};

	const onInboxKeyDown = (event: KeyboardEvent<HTMLUListElement>): void => {
		handleInboxKey(event.key, event.target, event.metaKey || event.ctrlKey || event.altKey, () =>
			event.preventDefault()
		);
	};

	useEventListener(
		'keydown',
		(rawEvent) => {
			const event = rawEvent as globalThis.KeyboardEvent;
			if (event.defaultPrevented) return;
			// Only bind j/k/o globally (arrows should keep scrolling normally outside the list).
			if (event.key !== 'j' && event.key !== 'k' && event.key !== 'o') return;
			handleInboxKey(event.key, event.target, event.metaKey || event.ctrlKey || event.altKey, () =>
				event.preventDefault()
			);
		},
		{ enabled: entries.length > 0 }
	);
	const card = (entry: BriefingEntry): ReactNode => {
		switch (entry.type) {
			case 'question': {
				const { question } = entry;
				const { topic } = question.record.classification;
				return (
					<QuestionCard
						question={question}
						focused={question.id === focusId}
						rule={rules.find((rule) => rule.id === question.record.decision.matchedRuleId)}
						timesAsked={
							decisions.filter((record) => !record.dryRun && record.classification.topic === topic)
								.length
						}
						onOpen={onOpen}
						onMakeRule={onMakeRule}
						onEditRule={onEditRule}
					/>
				);
			}
			case 'unaccounted':
				return <UnaccountedCard question={entry.question} onOpen={onOpen} />;
			case 'stopped':
				return <StoppedCard stoppage={entry.stoppage} onOpen={onOpen} />;
			case 'ask': {
				const { id, title, detail, requestedAction, options } = entry.ask;
				// A replaced question starts a fresh card, so an answer picked for the old one is
				// never sent for the new one. Asking the same again keeps what was typed.
				const question = canonicalJson([
					id,
					title,
					detail,
					requestedAction ?? null,
					options ?? null,
				]);
				return <AskCard key={question} theme={theme} ask={entry.ask} onOpen={onOpen} />;
			}
			case 'task':
				return <StuckTaskCard task={entry.task} onOpen={onOpen} />;
			case 'prompt':
				return <PromptCard prompt={entry.prompt} onOpen={onOpen} />;
			case 'approval':
				return approval;
		}
	};
	if (entries.length === 0) return null;
	const earlierIds = entries
		.filter(
			(entry): entry is Extract<BriefingEntry, { type: 'question' }> =>
				entry.type === 'question' && !!entry.question.unrecorded
		)
		.map((entry) => entry.question.id);
	const entryBadge = (entry: BriefingEntry): { tone: 'bad' | 'warn'; label: string } => {
		switch (entry.type) {
			case 'stopped':
				return {
					tone: 'bad',
					label: entry.stoppage.chats[0]?.signedOut ? 'Signed out' : 'Stopped',
				};
			case 'unaccounted':
				return { tone: 'bad', label: 'High risk' };
			case 'question':
				return entry.question.highRisk
					? { tone: 'bad', label: 'High risk' }
					: entry.question.earlierReply?.fate === 'refused'
						? { tone: 'bad', label: 'Not delivered' }
						: { tone: 'warn', label: 'Decision' };
			case 'ask':
				return entry.ask.severity === 'critical' || entry.ask.severity === 'high'
					? { tone: 'bad', label: 'Urgent' }
					: { tone: 'warn', label: 'Decision' };
			case 'task':
				return entry.task.kind === 'failed'
					? { tone: 'bad', label: 'Failed' }
					: { tone: 'warn', label: 'Review' };
			case 'prompt':
				return { tone: 'warn', label: 'In chat' };
			case 'approval':
				return { tone: 'warn', label: 'Approval' };
		}
	};

	return (
		<Section
			title={`Needs your decision (${entries.length})`}
			action={
				earlierIds.length >= 2 ? (
					<div className="pnl-actions">
						<PnlButton
							kind="quiet"
							onClick={() => void changePianolaAttention({ dismissMany: earlierIds })}
						>
							Dismiss {earlierIds.length} pre-existing
						</PnlButton>
					</div>
				) : undefined
			}
		>
			<ul className="pnl-only" onKeyDown={onInboxKeyDown}>
				{entries.map((entry) => {
					const badge = entryBadge(entry);
					const redundantTaskLine =
						entry.type === 'task' && /^(?:failed|waits for your review)$/i.test(entry.line.trim());
					const displayLine = redundantTaskLine
						? (entry.task.agentName ?? entry.task.programTitle ?? '')
						: entry.line;
					return (
						<li
							key={entry.key}
							tabIndex={-1}
							ref={(el) => {
								if (el) itemRefs.current.set(entry.key, el);
								else itemRefs.current.delete(entry.key);
							}}
						>
							{entry.key === open ? (
								card(entry)
							) : (
								<button
									type="button"
									className="pnl-line"
									data-tone={badge.tone}
									data-task={redundantTaskLine ? 'true' : undefined}
									onClick={() => selectEntry(entry.key)}
								>
									<Dot tone={badge.tone} />
									<span className="pnl-pill" data-tone={badge.tone}>
										{badge.label}
									</span>
									<strong>{entry.name}</strong>
									{displayLine && <span>{displayLine}</span>}
									{entry.since > 0 && (
										<span className="pnl-meta">{formatRelativeTime(entry.since)}</span>
									)}
									<ChevronRight className="w-3.5 h-3.5 shrink-0 opacity-60" aria-hidden="true" />
								</button>
							)}
						</li>
					);
				})}
			</ul>
		</Section>
	);
}
