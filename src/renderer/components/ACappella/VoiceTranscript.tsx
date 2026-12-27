/**
 * The live transcript: what was said, where it went, and what is being said back.
 *
 * Three things happen here that a plain message list does not do:
 *
 *   - **Partials settle rather than jump.** An interim hypothesis renders as a
 *     dimmed, italic line at the bottom; when it settles it is replaced by the
 *     final in the feed. Rendering partials as ordinary lines would leave the
 *     scrollback full of half-heard sentences that were never actually said.
 *   - **Route chips are addresses, not decoration.** The line narrating a
 *     dispatch carries where it went, and the chip is clickable: "I said that
 *     out loud, where did it land" is the question this panel exists to answer,
 *     and answering it with text the user then has to go and find by hand
 *     answers only half of it.
 *   - **The sentence being spoken is highlighted.** The scheduler emits
 *     `speak-sentence` just BEFORE the audio reaches the sink, so the last
 *     sentence in the run is the one currently coming out of the speakers.
 *
 * Virtualized through `@tanstack/react-virtual` with `measureElement`, the same
 * pattern the group chat and history panels use: rows here are markdown and
 * genuinely variable in height, so a fixed row estimate would misplace the
 * scroll position on any reply longer than a line.
 *
 * It follows the newest line through `useStickToBottom`, and lets go while the
 * reader is scrolled up in it.
 */

import { useCallback, useMemo, useRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { CornerDownRight } from 'lucide-react';
import type { Theme } from '../../types';
import { readableTextOn } from '../../../shared/colorContrast';
import type { DispatchAction } from '../../../shared/acappella/protocol';
import { useGroupChatStore } from '../../stores/groupChatStore';
import { useElementSize } from '../../hooks/ui/useElementWidth';
import { useStickToBottom } from '../../hooks/ui/useStickToBottom';
import { jumpToVoiceTab } from '../../hooks/voice/useVoiceAgentActions';
import {
	useVoiceSessionStore,
	type VoiceFeedEntry,
	type VoiceFeedRoute,
	type VoiceSpeechRun,
} from '../../stores/voiceSessionStore';
import { Markdown } from '../Markdown';

export interface VoiceTranscriptProps {
	theme: Theme;
	/**
	 * Take all the height the parent flex column has left, instead of growing
	 * with the conversation up to {@link NATURAL_MAX_HEIGHT}. For a window the
	 * user sizes.
	 */
	fill?: boolean;
	onNavigate?: (route: VoiceFeedRoute) => void;
}

/** Who said a line. `Maestro` is the session narrating itself. */
const KIND_LABELS: Record<VoiceFeedEntry['kind'], string> = {
	you: 'You',
	assistant: 'Agent',
	system: 'Maestro',
};

/** What the dispatch did to the tab, in the words the chip shows. */
const ACTION_LABELS: Record<DispatchAction, string> = {
	created: 'new tab',
	recalled: 'back to tab',
	focused: 'current tab',
};

/**
 * A row's height before it has been measured.
 *
 * Deliberately near the short end: an underestimate is corrected upward on the
 * first measure pass, while an overestimate leaves a gap under the last row that
 * the user sees as the list failing to reach the bottom.
 */
const ESTIMATED_ROW_HEIGHT = 34;

/** How tall the scroll area grows, in px, when nothing else decides its height. */
const NATURAL_MAX_HEIGHT = 220;

export function VoiceTranscript({ theme, fill = false, onNavigate }: VoiceTranscriptProps) {
	const feed = useVoiceSessionStore((s) => s.feed);
	const partial = useVoiceSessionStore((s) => s.partialTranscript);
	const speech = useVoiceSessionStore((s) => s.speech);
	// Heard, but no words to show yet. On a busy computer that lasts seconds, and
	// "Nothing said yet" over someone's own voice reads as a dead microphone.
	const pending = useVoiceSessionStore((s) => {
		if (s.state !== 'listening' || s.partialTranscript) return null;
		if (s.speechDetected) return 'Hearing you...';
		return s.transcribing ? 'Heard you. Working out the words...' : null;
	});

	const containerRef = useRef<HTMLDivElement | null>(null);

	const virtualizer = useVirtualizer({
		count: feed.length,
		getScrollElement: () => containerRef.current,
		estimateSize: () => ESTIMATED_ROW_HEIGHT,
		getItemKey: (index) => feed[index]?.id ?? index,
		overscan: 6,
		// jsdom has no layout, so without a seed rect the virtualizer reports a zero
		// viewport and renders nothing at all - which would make every test here
		// pass against an empty list.
		initialRect: { width: 320, height: NATURAL_MAX_HEIGHT },
	});

	// Follow the conversation. The key is everything that moves the last line: new
	// words, a row that measured taller than its estimate, and the box itself
	// changing height, which hides the tail without firing a scroll event.
	const { height: boxHeight } = useElementSize(containerRef);
	const stickRef = useStickToBottom<HTMLDivElement>(
		[
			feed.length,
			virtualizer.getTotalSize(),
			partial,
			pending,
			speech?.utteranceId,
			speech?.sentences.length,
			speech?.endedReason,
			boxHeight,
		].join('|')
	);
	const setContainer = useCallback(
		(node: HTMLDivElement | null) => {
			containerRef.current = node;
			stickRef(node);
		},
		[stickRef]
	);

	const accentText = useMemo(
		() => readableTextOn(theme.colors.accent, [theme.colors.bgSidebar]),
		[theme.colors.accent, theme.colors.bgSidebar]
	);

	const items = virtualizer.getVirtualItems();

	return (
		<div
			data-testid="voice-transcript"
			role="log"
			aria-label="Voice transcript"
			// The minimum is what stops the notices and the open send panel from
			// squeezing it out: past that point the HUD scrolls instead.
			className={`select-text ${fill ? 'flex-1 min-h-24 flex flex-col' : ''}`}
		>
			<div
				ref={setContainer}
				className={`overflow-y-auto scrollbar-thin px-3 py-2 ${fill ? 'flex-1 min-h-0' : ''}`}
				style={{ maxHeight: fill ? undefined : NATURAL_MAX_HEIGHT }}
			>
				{feed.length === 0 && !partial && !pending && (
					<div className="text-xs-plus italic" style={{ color: theme.colors.textDim }}>
						Nothing said yet.
					</div>
				)}

				{feed.length > 0 && (
					<div style={{ height: virtualizer.getTotalSize(), position: 'relative', width: '100%' }}>
						{items.map((item) => {
							const entry = feed[item.index];
							if (!entry) return null;
							return (
								<div
									key={item.key}
									ref={virtualizer.measureElement}
									data-index={item.index}
									data-testid="voice-transcript-entry"
									data-kind={entry.kind}
									className="pb-1.5"
									style={{
										position: 'absolute',
										top: 0,
										left: 0,
										width: '100%',
										transform: `translateY(${item.start}px)`,
									}}
								>
									<TranscriptLine
										theme={theme}
										entry={entry}
										accentText={accentText}
										onNavigate={onNavigate}
									/>
								</div>
							);
						})}
					</div>
				)}

				{/*
				 * The live hypothesis, outside the virtual list. It has no id, it is
				 * replaced wholesale on every update, and it is always last - giving it
				 * a row in a measured list would remeasure the whole tail several times
				 * a second for a line that is about to be deleted.
				 */}
				{pending && (
					<div
						data-testid="voice-transcript-pending"
						className="text-xs-plus leading-snug italic pt-0.5"
						style={{ color: theme.colors.textDim }}
					>
						{pending}
					</div>
				)}

				{partial && (
					<div
						data-testid="voice-transcript-partial"
						className="text-xs-plus leading-snug italic pt-0.5"
						style={{ color: theme.colors.textDim }}
					>
						{partial}
					</div>
				)}

				{speech && speech.sentences.length > 0 && (
					<SpokenRun theme={theme} speech={speech} accentText={accentText} />
				)}
			</div>
		</div>
	);
}

function TranscriptLine({
	theme,
	entry,
	accentText,
	onNavigate,
}: {
	theme: Theme;
	entry: VoiceFeedEntry;
	onNavigate?: (route: VoiceFeedRoute) => void;
	accentText: string;
}) {
	return (
		<div className="text-xs-plus leading-snug">
			<span
				className="font-bold mr-1"
				style={{ color: entry.kind === 'you' ? accentText : theme.colors.textDim }}
			>
				{KIND_LABELS[entry.kind]}
			</span>
			{entry.kind === 'assistant' ? (
				// Agents write markdown even when they are being read out loud, and the
				// shared chat preset is what already knows how to render it (and how to
				// make its file paths clickable). A hand-rolled ReactMarkdown here would
				// be a second, drifting copy of that map.
				<span className="inline-block align-top max-w-full">
					<Markdown preset="chat" theme={theme} content={entry.text} />
				</span>
			) : (
				<span style={{ color: theme.colors.textMain }}>{entry.text}</span>
			)}
			{entry.route && <RouteChip theme={theme} route={entry.route} onNavigate={onNavigate} />}
		</div>
	);
}

/**
 * "Backend / Auth Refactor (new tab)", clickable.
 *
 * A real `<button>` rather than a styled span: it navigates, so it has to be
 * reachable by keyboard and announced as something that can be activated.
 */
function RouteChip({
	theme,
	route,
	onNavigate,
}: {
	theme: Theme;
	route: VoiceFeedRoute;
	onNavigate?: (route: VoiceFeedRoute) => void;
}) {
	const label = route.tabName ? `${route.agentName} / ${route.tabName}` : route.agentName;
	const description = `${label} (${ACTION_LABELS[route.action]})`;

	const onClick = useCallback(() => {
		if (onNavigate) {
			onNavigate(route);
			return;
		}
		if (route.groupChatId) useGroupChatStore.getState().setActiveGroupChatId(route.groupChatId);
		else jumpToVoiceTab(route.agentSessionId, route.tabId);
	}, [route, onNavigate]);

	return (
		<button
			type="button"
			data-testid="voice-route-chip"
			data-agent-session-id={route.agentSessionId}
			data-tab-id={route.tabId}
			onClick={onClick}
			aria-label={`Go to ${description}`}
			title={`Go to ${description}`}
			className="ml-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-2xs align-middle focus:outline-none focus-visible:ring-2 hover:opacity-80"
			style={{
				backgroundColor: theme.colors.bgActivity,
				color: readableTextOn(theme.colors.accent, [theme.colors.bgActivity]),
				border: `1px solid ${theme.colors.border}`,
			}}
		>
			<CornerDownRight className="w-2.5 h-2.5" aria-hidden="true" />
			<span className="truncate max-w-[180px]">{description}</span>
		</button>
	);
}

/**
 * The reply as it is spoken, one sentence at a time.
 *
 * Outside the virtual list for the same reason the partial is: it grows by one
 * sentence every couple of seconds and is always at the bottom, so it is cheaper
 * and steadier to render it whole than to keep remeasuring a growing tail row.
 */
function SpokenRun({
	theme,
	speech,
	accentText,
}: {
	theme: Theme;
	speech: VoiceSpeechRun;
	accentText: string;
}) {
	// `speak-sentence` is emitted just before the audio reaches the sink, so the
	// newest sentence is the one being heard - until the run ends, at which point
	// nothing is being spoken and nothing should be highlighted.
	const speakingIndex = speech.endedReason === null ? speech.sentences.length - 1 : -1;

	return (
		<div data-testid="voice-transcript-spoken" className="text-xs-plus leading-snug pt-0.5">
			{speech.sentences.map((sentence, index) => {
				const current = index === speakingIndex;
				return (
					<span
						key={index}
						data-testid={current ? 'voice-transcript-speaking' : undefined}
						aria-current={current ? 'true' : undefined}
						style={{
							color: current ? accentText : theme.colors.textDim,
							fontWeight: current ? 600 : undefined,
						}}
					>
						{sentence}{' '}
					</span>
				);
			})}
			{speech.endedReason === 'cancelled' && (
				<span style={{ color: theme.colors.textDim }}>(cut off)</span>
			)}
		</div>
	);
}

export default VoiceTranscript;
