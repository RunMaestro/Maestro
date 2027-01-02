/**
 * RetryStatusCard - the collapsed Agent Resilience "outage" bubble in the chat
 * transcript. When an agent turn fails with a recoverable upstream error and
 * resilience auto-retries, ALL of the repeated attempts collapse into this one
 * live card instead of spraying a wall of error bubbles. It shows, at a glance:
 *   - which failure mode (service overloaded, plan quota exhausted, or the
 *     agent's link down: ssh or the hosted agent's Maestro host),
 *   - how many times we've retried,
 *   - how long the outage has lasted (since the first failure),
 *   - when the next attempt fires (live countdown), and
 *   - a "Retry now" button to skip the timer + "Stop" to give up.
 *
 * Driven entirely by the persistent `retryStore.outages[outageId]` record, which
 * outlives the active retry so the card freezes into a "Recovered" / "Stopped"
 * summary once the outage resolves. Anchored in the transcript by a marker
 * `LogEntry` carrying `retryOutageId` (see `useAgentErrorListener`).
 */

import React, { useEffect, useState } from 'react';
import { AlertTriangle, Check, RefreshCw, UserRoundCog, X, Zap } from 'lucide-react';

import {
	useRetryStore,
	useRetryStatus,
	retryNow,
	cancelRetry,
	hostSettledText,
	CUT_REPLY_TEXT,
	CUT_REPLY_STOPPED_TEXT,
} from '../stores/retryStore';
import { useHostRetriesTab } from '../hooks/agent/useTabRetrying';
import { retryingErrorText } from '../../shared/failureScreen';
import { useModalStore } from '../stores/modalStore';
import { useSessionStore } from '../stores/sessionStore';
import { getProviderProfileConfig } from '../../shared/providerProfiles';
import { formatDurationHuman } from '../../shared/formatters';
import { describeQuotaWindow } from '../../shared/quotaLimitDetail';
import { activeStatusHalo, getConnectingColor } from '../utils/theme';
import { CountdownBar } from './ui/CountdownBar';
import { QuotaLimitEvidence } from './ui/QuotaLimitEvidence';
import type { Theme } from '../types';

interface RetryStatusCardProps {
	outageId: string;
	theme: Theme;
	/**
	 * The marker entry's original error text. Rendered as a graceful fallback
	 * when the in-memory outage record is gone (e.g. after an app restart, which
	 * clears `retryStore` but keeps the persisted transcript) so an old marker
	 * doesn't collapse to an empty row.
	 */
	fallbackText?: string;
	/** The agent whose transcript holds the marker: a hosted one's outage lives on its host. */
	sessionId?: string;
}

/** The note for a marker with no outage record here: an old outage, or one its host is retrying. */
function RetryNote({
	outageId,
	text,
	sessionId,
	theme,
}: {
	outageId: string;
	text: string;
	sessionId?: string;
	theme: Theme;
}): React.ReactElement {
	// Only the newest card of a tab is the one its host still retries.
	const tabId = useSessionStore(
		(s) =>
			s.sessions
				.find((session) => session.id === sessionId)
				?.aiTabs.find(
					(tab) =>
						tab.logs.filter((entry) => entry.retryOutageId).at(-1)?.retryOutageId === outageId
				)?.id
	);
	const hostRetries = useHostRetriesTab(sessionId ?? '', tabId ?? '');
	return (
		<div
			className="flex items-center gap-2 px-3 py-2 rounded-lg border text-sm select-none"
			style={{
				borderColor: theme.colors.border,
				backgroundColor: theme.colors.bgSidebar,
				color: theme.colors.textDim,
			}}
			role="status"
		>
			<AlertTriangle className="w-4 h-4 flex-shrink-0" style={{ color: theme.colors.textDim }} />
			<span>{hostRetries ? retryingErrorText(text) : text}</span>
		</div>
	);
}

function StatBlock({
	label,
	value,
	color,
}: {
	label: string;
	value: string;
	color: string;
}): React.ReactElement {
	return (
		<div className="flex flex-col gap-0.5 min-w-0">
			<span className="text-2xs uppercase tracking-wide opacity-70" style={{ color }}>
				{label}
			</span>
			<span className="text-sm font-medium tabular-nums" style={{ color }}>
				{value}
			</span>
		</div>
	);
}

export function RetryStatusCard({
	outageId,
	theme,
	fallbackText,
	sessionId,
}: RetryStatusCardProps): React.ReactElement | null {
	const outage = useRetryStore((s) => s.outages[outageId]);

	// What the retry is ACTUALLY doing, which the outage record cannot say. See
	// useRetryStatus: `nextRetryAt` is untouched by an early fire, so the
	// arithmetic below keeps counting down over a resend that is already running.
	const retryStatus = useRetryStatus(outage?.sessionId ?? '', outage?.tabId ?? '');

	// A spent quota is the moment another account is worth reaching for, so the
	// card offers the switcher for providers that have accounts at all. Whether
	// THIS agent can switch (an API key cannot) is the modal's call - it says why.
	const offersAccountSwitch = useSessionStore((s) => {
		const toolType = s.sessions.find((session) => session.id === outage?.sessionId)?.toolType;
		return !!toolType && !!getProviderProfileConfig(toolType);
	});

	// Constitutional "stuck / backing off" hue - pulsing orange, distinct from
	// thinking-yellow. Theme-derived so it tracks the palette (see getConnectingColor).
	const outageColor = getConnectingColor(theme);

	// Tick once a second to drive the live "elapsed" + "next attempt" readouts.
	const [now, setNow] = useState(() => Date.now());
	const isActive = outage?.status === 'active';
	useEffect(() => {
		if (!isActive) return;
		const id = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(id);
	}, [isActive]);

	// No live record (e.g. a resolved outage from a prior session after restart):
	// degrade gracefully to a dim one-line note instead of an empty row.
	if (!outage) {
		if (!fallbackText) return null;
		return (
			<RetryNote outageId={outageId} text={fallbackText} sessionId={sessionId} theme={theme} />
		);
	}

	// Name the window that was actually exhausted when the provider told us which
	// one it was. "5-hour session limit reached" and "Weekly limit reached" are
	// hours vs days of waiting, and the generic label cannot tell them apart.
	// `describeQuotaWindow(undefined)` is the safe generic, so a payload without
	// a window still reads sensibly.
	// A link that was down is not a provider outage: name the connection, never
	// "Service overloaded", for an SSH and a hosted agent alike.
	const connectionLost = outage.cause === 'connection';
	// The link cut a reply mid-stream and the message runs again (F-H6-3): the text above the card
	// is the cut run, never the start of the reply below it. A kept message its host already had
	// is not run again, so it says nothing of the kind.
	const cutReplyNote =
		connectionLost && outage.cutReply && !outage.settledByHost ? ` ${CUT_REPLY_TEXT}` : '';
	// Claude Code never started the turn on the machine that ran it (a busy host, or a startup
	// prompt it could not get past): nothing reached the provider, so never "Service overloaded".
	// The same holds for a message that met another turn still running in its conversation.
	const strategyLabel = connectionLost
		? 'Connection lost'
		: outage.cause === 'startup'
			? 'Claude Code did not start'
			: outage.cause === 'collision'
				? 'Conversation busy'
				: outage.strategy === 'availability'
					? 'Service overloaded'
					: outage.quota
						? `${describeQuotaWindow(outage.quota)} reached`
						: 'Plan quota exhausted';
	// `attempts` is the 0-indexed count of the next resend, so it doubles as the
	// number of retries already dispatched. Guard the plural.
	const retryCount = outage.attempts;

	// -- Resolved states: freeze into a compact one-line summary. -----------------
	if (outage.status === 'recovered') {
		const totalMs = (outage.resolvedAt ?? outage.startedAt) - outage.startedAt;
		// `attempts` counts reschedules, so the resend that got through is not in
		// it (the same correction `resolveOutage` makes for the Usage Dashboard).
		const sentCount = retryCount + 1;
		const headline = connectionLost
			? 'Connection restored.'
			: outage.cause === 'startup'
				? 'Claude Code started.'
				: outage.cause === 'collision'
					? 'Message sent.'
					: outage.strategy === 'availability'
						? 'Connection recovered.'
						: 'Quota restored.';
		const retries = `${sentCount} ${sentCount === 1 ? 'retry' : 'retries'}`;
		const over = totalMs > 0 ? ` over ${formatDurationHuman(totalMs)}` : '';
		return (
			<div
				className="flex items-center gap-2 px-3 py-2 rounded-lg border text-sm select-none"
				style={{
					borderColor: theme.colors.success + '40',
					backgroundColor: theme.colors.success + '12',
					color: theme.colors.textMain,
				}}
				role="status"
			>
				<Check className="w-4 h-4 flex-shrink-0" style={{ color: theme.colors.success }} />
				<span>
					<span className="font-medium">{headline}</span>{' '}
					<span style={{ color: theme.colors.textDim }}>
						{connectionLost && outage.settledByHost
							? hostSettledText(outage)
							: connectionLost
								? `Sent after ${retries}${over}, once the link was back.${cutReplyNote}`
								: `${strategyLabel} cleared after ${retries}${over}.`}
					</span>
				</span>
			</div>
		);
	}

	if (outage.status === 'failed') {
		return (
			<div
				className="flex items-center gap-2 px-3 py-2 rounded-lg border text-sm select-none"
				style={{
					borderColor: theme.colors.border,
					backgroundColor: theme.colors.bgSidebar,
					color: theme.colors.textDim,
				}}
				role="status"
			>
				<X className="w-4 h-4 flex-shrink-0" style={{ color: theme.colors.error }} />
				<span>
					<span className="font-medium" style={{ color: theme.colors.textMain }}>
						Auto-retry ended.
					</span>{' '}
					The resend failed with a different error: {outage.failureMessage}
				</span>
			</div>
		);
	}

	if (outage.status === 'stopped') {
		return (
			<div
				className="flex items-center gap-2 px-3 py-2 rounded-lg border text-sm select-none"
				style={{
					borderColor: theme.colors.border,
					backgroundColor: theme.colors.bgSidebar,
					color: theme.colors.textDim,
				}}
				role="status"
			>
				<X className="w-4 h-4 flex-shrink-0" style={{ color: theme.colors.textDim }} />
				<span>
					<span className="font-medium" style={{ color: theme.colors.textMain }}>
						Auto-retry stopped.
					</span>{' '}
					{connectionLost ? 'The link was still down' : `${strategyLabel} was not resolved`} after{' '}
					{retryCount} {retryCount === 1 ? 'retry' : 'retries'}.
					{cutReplyNote && ` ${CUT_REPLY_STOPPED_TEXT}`}
				</span>
			</div>
		);
	}

	// -- Active outage: live status + controls. -----------------------------------
	const elapsedMs = Math.max(0, now - outage.startedAt);
	const remainingMs = outage.nextRetryAt - now;
	// Prefer the live entry; fall back to the countdown only when there is no
	// entry left to ask (a record whose retry has already been cleared).
	const isFiring = retryStatus ? retryStatus === 'in-flight' : remainingMs <= 0;

	return (
		<div
			className="flex flex-col gap-3 px-3.5 py-3 rounded-lg border text-sm select-none"
			style={{
				borderColor: outageColor + '55',
				backgroundColor: outageColor + '10',
				color: theme.colors.textMain,
			}}
			role="status"
			aria-live="polite"
		>
			<div className="flex items-center gap-2">
				{/* Static live dot, not an `animate-ping` ring (see activeStatusHalo). */}
				<span
					className="inline-flex h-2.5 w-2.5 flex-shrink-0 rounded-full"
					style={{ backgroundColor: outageColor, boxShadow: activeStatusHalo(outageColor) }}
				/>
				<AlertTriangle className="w-4 h-4 flex-shrink-0" style={{ color: outageColor }} />
				<span className="font-medium" style={{ color: outageColor }}>
					{strategyLabel}
				</span>
				<span className="text-xs" style={{ color: theme.colors.textDim }}>
					auto-retrying
				</span>
			</div>

			{/* The evidence behind the verdict: which window, when it reopens, and
			    whether anything can be done. The heading above already names the
			    window, so the block only adds the rest. */}
			<QuotaLimitEvidence detail={outage.quota} theme={theme} hideWindowName />

			{cutReplyNote && (
				<div className="text-xs" style={{ color: theme.colors.textDim }}>
					{CUT_REPLY_TEXT}
				</div>
			)}

			<div className="flex items-center gap-6 flex-wrap">
				<StatBlock label="Retries" value={String(retryCount)} color={theme.colors.textMain} />
				<StatBlock
					label="Failing for"
					value={formatDurationHuman(elapsedMs)}
					color={theme.colors.textMain}
				/>
				<StatBlock
					label="Next attempt"
					value={isFiring ? 'now…' : `in ${formatDurationHuman(remainingMs)}`}
					color={theme.colors.textMain}
				/>
			</div>

			{!isFiring && (
				<CountdownBar
					endsAt={outage.nextRetryAt}
					startsAt={outage.retryArmedAt}
					theme={theme}
					color={outageColor}
				/>
			)}

			<div className="flex-wrap flex items-center gap-2">
				<button
					type="button"
					onClick={() => retryNow(outage.sessionId, outage.tabId)}
					disabled={isFiring}
					className="flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium transition-colors hover:opacity-80 disabled:opacity-50 disabled:cursor-not-allowed"
					style={{
						backgroundColor: outageColor + '22',
						color: outageColor,
						border: `1px solid ${outageColor}40`,
					}}
					title="Skip the timer and retry immediately"
				>
					{isFiring ? <Zap className="w-3.5 h-3.5" /> : <RefreshCw className="w-3.5 h-3.5" />}
					Try now
				</button>
				<button
					type="button"
					onClick={() => cancelRetry(outage.sessionId, outage.tabId)}
					className="flex items-center gap-1.5 px-3 py-1.5 rounded text-xs transition-colors hover:bg-white/10"
					style={{ color: theme.colors.textDim }}
					title="Stop auto-retrying"
				>
					<X className="w-3.5 h-3.5" />
					Stop
				</button>
				{outage.strategy !== 'availability' && offersAccountSwitch && (
					<button
						type="button"
						onClick={() =>
							useModalStore.getState().openModal('accountSwitcher', { sessionId: outage.sessionId })
						}
						className="flex items-center gap-1.5 px-3 py-1.5 rounded text-xs transition-colors hover:bg-white/10"
						style={{ color: theme.colors.textDim }}
						title="Keep working on another signed-in account instead of waiting"
					>
						<UserRoundCog className="w-3.5 h-3.5" />
						Switch account
					</button>
				)}
			</div>
		</div>
	);
}
