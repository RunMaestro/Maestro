/**
 * Search's preview for a tab hit: the tab's opening turns, a gap row for
 * everything between, and its closing turns, so one glance says what the
 * conversation set out to do and where it ended. The gap expands in place when
 * the tab's messages are here; a tab known only from History shows its synopses
 * and the gap just counts what History holds between them.
 */
import { memo, useState } from 'react';
import type { Theme } from '../../types';
import { selectStudioEnabled, useSettingsStore } from '../../stores/settingsStore';
import { Markdown } from '../Markdown';
import { DataviewSourceProvider } from '../Markdown/components/DataviewSourceContext';
import { HighlightSnippet } from '../ui/HighlightSnippet';
import { MiniBadge } from '../ui/MiniBadge';
import { truncateAtWordBoundary } from '../../../shared/formatters';
import {
	RECALL_SPEAKER_LABELS,
	RECALL_TAB_STATE_LABELS,
	type RecallTabHit,
	type RecallTabTurn,
} from '../../utils/recallSearch';

/** Longest text one preview turn renders; the tab itself has the rest. */
const TURN_MAX_CHARS = 2000;

export const RECALL_TAB_STATE_TITLES: Record<RecallTabHit['tabState'], string> = {
	open: 'This tab is open.',
	closed: 'This tab is closed. Opening it reopens it.',
	history: 'Only History remembers this tab. Opening it starts a tab on the same conversation.',
};

const Turn = memo(function Turn({ turn, theme }: { turn: RecallTabTurn; theme: Theme }) {
	const studio = useSettingsStore(selectStudioEnabled);
	return (
		<div
			className="py-2 border-b"
			style={{ borderColor: theme.colors.border }}
			data-testid="recall-tab-turn"
		>
			<div className="text-2xs pb-1" style={{ color: theme.colors.textDim }}>
				{studio && turn.label === RECALL_SPEAKER_LABELS.agent ? 'Reply' : turn.label}
				{turn.timestamp > 0 ? ` · ${new Date(turn.timestamp).toLocaleString()}` : ''}
			</div>
			<Markdown
				content={truncateAtWordBoundary(turn.text, TURN_MAX_CHARS)}
				theme={theme}
				preset="chat"
				chatLineBreaks
			/>
		</div>
	);
});

export function RecallTabPreview({
	hit,
	theme,
	proseScope,
}: {
	hit: RecallTabHit;
	theme: Theme;
	/** Class that scopes the chat prose rules (lists, quotes, callouts). */
	proseScope: string;
}) {
	const [expanded, setExpanded] = useState(false);
	const hidden = Math.max(0, hit.turnCount - hit.first.length - hit.last.length);
	const canExpand = hidden > 0 && hit.turns !== null;
	const middle =
		expanded && hit.turns
			? hit.turns.slice(hit.first.length, hit.turns.length - hit.last.length)
			: [];
	const unit = hit.tabState === 'history' ? 'History entr' : 'message';
	const plural = (n: number) =>
		hit.tabState === 'history' ? `${unit}${n === 1 ? 'y' : 'ies'}` : `${unit}${n === 1 ? '' : 's'}`;

	return (
		<>
			<div className="px-3 py-2 border-b text-xs" style={{ borderColor: theme.colors.border }}>
				<div className="flex items-center gap-2 min-w-0">
					<HighlightSnippet
						snippet={hit.tabName}
						range={hit.range}
						theme={theme}
						className="font-medium truncate text-xs"
					/>
					<MiniBadge
						theme={theme}
						label={RECALL_TAB_STATE_LABELS[hit.tabState]}
						title={RECALL_TAB_STATE_TITLES[hit.tabState]}
					/>
				</div>
				<div style={{ color: theme.colors.textDim }}>
					{hit.agentName} · {hit.turnCount} {plural(hit.turnCount)}
					{hit.firstTimestamp > 0 &&
						` · ${new Date(hit.firstTimestamp).toLocaleDateString()} - ${new Date(hit.timestamp).toLocaleDateString()}`}
				</div>
			</div>
			<div
				className={`flex-1 overflow-y-auto px-3 select-text ${proseScope}`}
				data-testid="recall-tab-preview"
			>
				<DataviewSourceProvider agentId={hit.agentId}>
					{hit.first.map((turn) => (
						<Turn key={turn.id} turn={turn} theme={theme} />
					))}
					{hidden > 0 && !expanded && (
						<button
							type="button"
							disabled={!canExpand}
							onClick={() => setExpanded(true)}
							className="w-full py-2 text-xs text-center border-b enabled:hover:underline"
							style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
							data-testid="recall-tab-gap"
						>
							• • • {hidden} more {plural(hidden)}
							{canExpand ? '' : ' in History'}
						</button>
					)}
					{middle.map((turn) => (
						<Turn key={turn.id} turn={turn} theme={theme} />
					))}
					{hit.last.map((turn) => (
						<Turn key={turn.id} turn={turn} theme={theme} />
					))}
					{hit.turnCount === 0 && (
						<div className="py-3 text-xs" style={{ color: theme.colors.textDim }}>
							This tab kept no messages. Opening it reopens its conversation.
						</div>
					)}
				</DataviewSourceProvider>
			</div>
		</>
	);
}
