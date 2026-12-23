/**
 * HistoryEntryFooter - the one-line meta row under a History entry: elapsed
 * time, cost, token source, the run's action pills, sender, and origin host.
 *
 * The Right Bar is narrow and user-resizable, so the row degrades in steps and
 * never wraps a pill: the action and sender pills drop their labels and become
 * icons first, then the host name truncates.
 */

import { useRef, type CSSProperties, type MouseEvent, type ReactNode } from 'react';
import { Award, Clock, Server, Ticket, User } from 'lucide-react';
import type { Theme, HistoryEntry } from '../../types';
import { formatElapsedTime } from '../../utils/formatters';
import { getTokenSourcePill } from '../../../shared/claudeTokenModeLabel';
import { hasAutoRunProgramme } from '../../../shared/autoRunProgramme';
import { openAutoRunProgrammeForEntry } from '../../services/autoRunProgramme';
import { useSettingsStore } from '../../stores/settingsStore';
import { useOptionalContentFits } from '../../hooks/ui/useOptionalLabelFits';

export interface HistoryEntryFooterProps {
	entry: HistoryEntry;
	theme: Theme;
	onOpenAboutModal?: () => void;
}

const META_PILL = 'text-2xs font-mono font-bold px-1.5 py-0.5 rounded-full';

function tint(color: string): CSSProperties {
	return { backgroundColor: `${color}20`, color, border: `1px solid ${color}40` };
}

/** An action pill: icon plus label, or the icon alone when the row is tight. */
function ActionPill({
	icon,
	label,
	title,
	color,
	showLabel,
	onClick,
}: {
	icon: ReactNode;
	label: string;
	title: string;
	color: string;
	showLabel: boolean;
	onClick: () => void;
}) {
	return (
		<button
			type="button"
			onClick={(e: MouseEvent) => {
				e.stopPropagation();
				onClick();
			}}
			className="flex items-center gap-1 px-2 py-0.5 rounded-full text-2xs font-bold transition-colors hover:opacity-80 shrink-0 min-h-[1.25rem]"
			style={tint(color)}
			title={title}
			aria-label={title}
		>
			{icon}
			{showLabel && label}
		</button>
	);
}

export function HistoryEntryFooter({ entry, theme, onOpenAboutModal }: HistoryEntryFooterProps) {
	const showProviderModePill = useSettingsStore((s) => s.showProviderModePill);
	const rowRef = useRef<HTMLDivElement>(null);

	// Claude-only per-turn token source pill (TUI = maestro-p / Max plan, API =
	// claude --print). Absent on non-Claude and older entries, and hidden entirely
	// when the "Provider Mode Pill" display setting is off. Shares its label and
	// tooltip with the live chat pill so the two can never drift.
	const tokenPill =
		showProviderModePill && entry.tokenSource
			? getTokenSourcePill({ mode: entry.tokenSource, reason: entry.tokenSourceReason })
			: null;
	const cost = entry.usageStats?.totalCostUsd ?? 0;
	const showAchievements = entry.achievementAction === 'openAbout' && Boolean(onOpenAboutModal);
	// The run's final entry carries its programme; older runs never recorded one.
	const hasProgramme = hasAutoRunProgramme(entry);
	const sender = entry.userDisplayName ?? entry.userName;

	const roomy = useOptionalContentFits(rowRef, {
		contentKey: [
			entry.elapsedTimeMs,
			cost,
			tokenPill?.label,
			showAchievements,
			hasProgramme,
			sender,
			entry.hostname,
		].join('|'),
	});

	if (
		entry.elapsedTimeMs === undefined &&
		cost <= 0 &&
		!tokenPill &&
		!showAchievements &&
		!hasProgramme &&
		!entry.userName &&
		!entry.hostname
	) {
		return null;
	}

	// Full width while there is room, so the row can tell when it runs out.
	const namePill = `flex items-center gap-1 ${META_PILL} ${roomy ? 'shrink-0' : 'min-w-0'}`;
	const nameStyle: CSSProperties = {
		backgroundColor: theme.colors.bgActivity,
		color: theme.colors.textDim,
		border: `1px solid ${theme.colors.border}`,
	};

	return (
		<div
			ref={rowRef}
			className="flex items-center gap-3 mt-2 pt-2 border-t overflow-hidden whitespace-nowrap"
			style={{ borderColor: theme.colors.border }}
			data-testid="history-entry-footer"
		>
			{entry.elapsedTimeMs !== undefined && (
				<div className="flex items-center gap-1 shrink-0">
					<Clock className="w-3 h-3" style={{ color: theme.colors.textDim }} />
					<span className="text-2xs font-mono" style={{ color: theme.colors.textDim }}>
						{formatElapsedTime(entry.elapsedTimeMs)}
					</span>
				</div>
			)}
			{cost > 0 && (
				<span
					className={`${META_PILL} shrink-0`}
					style={{
						backgroundColor: theme.colors.success + '15',
						color: theme.colors.success,
						border: `1px solid ${theme.colors.success}30`,
					}}
				>
					${cost.toFixed(2)}
				</span>
			)}
			{tokenPill && (
				<span
					className={`${META_PILL} shrink-0`}
					style={tint(
						tokenPill.isTui ? theme.colors.accent : (theme.colors.warning ?? theme.colors.accent)
					)}
					title={tokenPill.title}
				>
					{tokenPill.label}
				</span>
			)}
			{/* Everything after the metrics sits on the trailing edge. */}
			<div className={`flex items-center gap-2 ml-auto ${roomy ? 'shrink-0' : 'min-w-0'}`}>
				{showAchievements && (
					<ActionPill
						icon={<Award className="w-3 h-3 shrink-0" />}
						label="Achievements"
						title="View achievements"
						color={theme.colors.warning}
						showLabel={roomy}
						onClick={() => onOpenAboutModal?.()}
					/>
				)}
				{hasProgramme && (
					<ActionPill
						icon={<Ticket className="w-3 h-3 shrink-0" />}
						label="Programme"
						title="View this run as a theatre programme"
						color={theme.colors.accent}
						showLabel={roomy}
						onClick={() => void openAutoRunProgrammeForEntry(entry)}
					/>
				)}
				{/* Sender pill - shown for turns a logged-in browser sent */}
				{entry.userName && (
					<span
						className={`flex items-center gap-1 shrink-0 min-h-[1.25rem] ${META_PILL}`}
						style={nameStyle}
						title={`Sent by ${entry.userName}`}
						aria-label={`Sent by ${sender}`}
					>
						<User className="w-2.5 h-2.5 shrink-0" />
						{roomy && sender}
					</span>
				)}
				{/* Remote hostname pill - shown for entries from other hosts */}
				{entry.hostname && (
					<span className={namePill} style={nameStyle} title={`Origin: ${entry.hostname}`}>
						<Server className="w-2.5 h-2.5 shrink-0" />
						<span className="truncate">{entry.hostname}</span>
					</span>
				)}
			</div>
		</div>
	);
}
