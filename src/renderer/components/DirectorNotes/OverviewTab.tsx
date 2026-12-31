import { useRef, useImperativeHandle, forwardRef } from 'react';
import {
	History,
	Sparkles,
	ScanEye,
	Search,
	Keyboard,
	Layers,
	BarChart2,
	Eye,
	FileText,
	Bot,
	User,
	Terminal,
	Target,
	Settings,
} from 'lucide-react';
import type { Theme, Shortcut } from '../../types';
import { ShortcutKeys, type ShortcutChords } from '../ui/ShortcutHint';
import { formatCount } from '../../../shared/formatters';
import { IDEAL_END_STATE_MAX_LENGTH } from '../../../shared/directorNotesEndState';
import { HeaderActionButton } from '../ui/HeaderActionButton';
import { useSettingsStore } from '../../stores/settingsStore';
import { canOpenComputerHistory } from '../../utils/computerHistoryAvailability';

export interface TabFocusHandle {
	focus: () => void;
	/** Return true if the tab consumed the Escape (e.g. closed an inner search bar). */
	onEscape?: () => boolean;
}

/** `data-setting-id` of the Ideal End State textarea in Settings > Encore. */
export const IDEAL_END_STATE_SETTING_ID = 'encore-director-notes-ideal-end-state';

interface OverviewTabProps {
	theme: Theme;
	shortcuts: Record<string, Shortcut>;
	/** The configured Ideal End State; drives the "set / not set" status line. */
	idealEndState?: string;
	/** Deep-link to a `data-setting-id` in Settings. Omitted hides the button. */
	onOpenSetting?: (settingId: string) => void;
}

export const OverviewTab = forwardRef<TabFocusHandle, OverviewTabProps>(function OverviewTab(
	{ theme, shortcuts, idealEndState, onOpenSetting },
	ref
) {
	const containerRef = useRef<HTMLDivElement>(null);
	const maestroCueEnabled = useSettingsStore((s) => s.encoreFeatures?.maestroCue === true);
	const computerHistoryOffered = useSettingsStore((s) => canOpenComputerHistory(s.encoreFeatures));

	useImperativeHandle(ref, () => ({
		focus: () => containerRef.current?.focus(),
	}));
	const sectionHeaderClass = 'flex items-center gap-2 mb-3';
	const sectionContentClass = 'text-sm space-y-2 pl-7';
	const codeClass = 'px-1.5 py-0.5 rounded text-xs-plus font-mono';
	const endStateLength = idealEndState?.trim().length ?? 0;

	return (
		<div
			ref={containerRef}
			tabIndex={0}
			className="flex flex-col h-full overflow-y-auto p-6 scrollbar-thin outline-none"
		>
			<div className="max-w-3xl mx-auto space-y-6" style={{ color: theme.colors.textMain }}>
				{/* What it is */}
				<section>
					<div className={sectionHeaderClass}>
						<Layers className="w-5 h-5" style={{ color: theme.colors.accent }} />
						<h3 className="font-bold">What are Director's Notes?</h3>
					</div>
					<div className={sectionContentClass} style={{ color: theme.colors.textDim }}>
						<p>
							Director's Notes aggregates history from{' '}
							<strong style={{ color: theme.colors.textMain }}>all your active agents</strong> into
							a single timeline. Instead of switching between tabs to check what each agent has been
							doing, you get a bird's-eye view of every completed task, decision, and interaction.
						</p>
						<p>
							Think of it as your project logbook - a searchable, filterable record of everything
							that's been accomplished.
						</p>
					</div>
				</section>

				{/* Tabs overview */}
				<section>
					<div className={sectionHeaderClass}>
						<FileText className="w-5 h-5" style={{ color: theme.colors.accent }} />
						<h3 className="font-bold">Tabs</h3>
					</div>
					<div className={sectionContentClass} style={{ color: theme.colors.textDim }}>
						<div className="space-y-3">
							<div className="flex items-start gap-3">
								<div className="flex items-center gap-1.5 shrink-0 mt-0.5">
									<History className="w-4 h-4" style={{ color: theme.colors.accent }} />
									<strong style={{ color: theme.colors.textMain }}>Unified History</strong>
								</div>
								<p>
									Chronological list of all history entries across every agent, with filters and
									search.
								</p>
							</div>
							<div className="flex items-start gap-3">
								<div className="flex items-center gap-1.5 shrink-0 mt-0.5">
									<Sparkles className="w-4 h-4" style={{ color: theme.colors.accent }} />
									<strong style={{ color: theme.colors.textMain }}>AI Overview</strong>
								</div>
								<p>
									An AI-generated synopsis of recent work - auto-generated when you open Director's
									Notes.
								</p>
							</div>
						</div>
					</div>
				</section>

				{/* Ideal End State */}
				<section>
					<div className={sectionHeaderClass}>
						<Target className="w-5 h-5" style={{ color: theme.colors.accent }} />
						<h3 className="font-bold">Ideal End State</h3>
					</div>
					<div className={sectionContentClass} style={{ color: theme.colors.textDim }}>
						<p>
							Tell Director's Notes where you are trying to get to, and the AI Overview stops being
							a plain recap. It puts the projects you name first, frames{' '}
							<strong style={{ color: theme.colors.textMain }}>Next Steps</strong> around them, and
							adds a{' '}
							<strong style={{ color: theme.colors.textMain }}>
								Progress Toward Ideal End State
							</strong>{' '}
							section that measures how far the lookback window moved you. Leave it empty and the
							notes are a recap only.
						</p>
						<p>A good end state answers three questions for each project in flight:</p>
						<ul className="list-disc pl-5 space-y-1">
							<li>
								<strong style={{ color: theme.colors.textMain }}>What is the project?</strong> One
								line, in your own words.
							</li>
							<li>
								<strong style={{ color: theme.colors.textMain }}>Which agents work on it?</strong>{' '}
								Use their Left Bar names, so the notes can attribute the work.
							</li>
							<li>
								<strong style={{ color: theme.colors.textMain }}>What does done look like?</strong>{' '}
								A state you can check, not a direction. "The new schema is live and the legacy path
								is deleted" beats "improve the ingest pipeline".
							</li>
						</ul>
						<div
							className="rounded border p-3 text-xs-plus whitespace-pre-line"
							style={{
								borderColor: theme.colors.border,
								backgroundColor: theme.colors.bgActivity,
								color: theme.colors.textMain,
							}}
						>
							{
								'Shipping v2 of the ingest pipeline. Agents parser-a, parser-b and schema-migration are on it. Done means the new schema is live and the legacy path is deleted.\n\nDocs rewrite (agent docs-refresh). Done means every page under /guides covers the new CLI flags.'
							}
						</div>
						<div className="flex items-center gap-3 pt-1">
							{onOpenSetting && (
								<HeaderActionButton
									theme={theme}
									onClick={() => onOpenSetting(IDEAL_END_STATE_SETTING_ID)}
									icon={<Settings />}
									testId="director-notes-help-ideal-end-state"
								>
									{endStateLength > 0 ? 'Edit Ideal End State' : 'Set Ideal End State'}
								</HeaderActionButton>
							)}
							<span className="text-xs" data-testid="director-notes-help-ideal-end-state-status">
								{endStateLength > 0
									? `Set (${formatCount(endStateLength)} of ${formatCount(IDEAL_END_STATE_MAX_LENGTH)} characters). The next synopsis uses it.`
									: 'Not set. Synopses are a recap only.'}
							</span>
						</div>
					</div>
				</section>

				{/* Entry types */}
				<section>
					<div className={sectionHeaderClass}>
						<Eye className="w-5 h-5" style={{ color: theme.colors.accent }} />
						<h3 className="font-bold">Entry Types</h3>
					</div>
					<div className={sectionContentClass} style={{ color: theme.colors.textDim }}>
						<div className="flex items-start gap-3">
							<span
								className="flex items-center gap-1 px-2 py-0.5 rounded-full text-2xs font-bold uppercase shrink-0"
								style={{
									backgroundColor: theme.colors.accent + '20',
									color: theme.colors.accent,
									border: `1px solid ${theme.colors.accent}40`,
								}}
							>
								<User className="w-2.5 h-2.5" />
								USER
							</span>
							<p>
								Interactive work sessions - created via{' '}
								<code className={codeClass} style={{ backgroundColor: theme.colors.bgActivity }}>
									/history
								</code>{' '}
								or{' '}
								<code className={codeClass} style={{ backgroundColor: theme.colors.bgActivity }}>
									/clear
								</code>
								.
							</p>
						</div>
						<div className="flex items-start gap-3">
							<span
								className="flex items-center gap-1 px-2 py-0.5 rounded-full text-2xs font-bold uppercase shrink-0"
								style={{
									backgroundColor: theme.colors.warning + '20',
									color: theme.colors.warning,
									border: `1px solid ${theme.colors.warning}40`,
								}}
							>
								<Bot className="w-2.5 h-2.5" />
								AUTO
							</span>
							<p>Automatically generated after each Auto Run task completes.</p>
						</div>
					</div>
				</section>

				{/* Activity graph */}
				<section>
					<div className={sectionHeaderClass}>
						<BarChart2 className="w-5 h-5" style={{ color: theme.colors.accent }} />
						<h3 className="font-bold">Activity Graph</h3>
					</div>
					<div className={sectionContentClass} style={{ color: theme.colors.textDim }}>
						<p>
							The bar graph in the Unified History header visualizes activity over time.
							<strong style={{ color: theme.colors.textMain }}> Right-click</strong> to change the
							lookback period.
							<strong style={{ color: theme.colors.textMain }}> Click a bar</strong> to jump to
							entries in that time range.
						</p>
					</div>
				</section>

				{/* Computer History */}
				{computerHistoryOffered && (
					<section>
						<div className={sectionHeaderClass}>
							<ScanEye className="w-5 h-5" style={{ color: theme.colors.accent }} />
							<h3 className="font-bold">Computer History</h3>
						</div>
						<div className={sectionContentClass} style={{ color: theme.colors.textDim }}>
							<p>
								The AI Overview can read your Computer History digests too. It then knows what
								became of your agents' work, what held you up, and what is still open, and it groups
								the work no agent did under "Outside Maestro". Turn it on with the Computer History
								button on that tab. It is off by default.
							</p>
						</div>
					</section>
				)}

				{/* Search */}
				<section>
					<div className={sectionHeaderClass}>
						<Search className="w-5 h-5" style={{ color: theme.colors.accent }} />
						<h3 className="font-bold">Search</h3>
					</div>
					<div className={sectionContentClass} style={{ color: theme.colors.textDim }}>
						<p>
							Press <ShortcutKeys theme={theme} keys={['Meta', 'f']} className="align-middle" /> to
							search across all entry summaries and agent names. Results filter the list in
							real-time. The search bar shows match count and supports previous/next navigation with{' '}
							<ShortcutKeys theme={theme} keys={['Enter']} className="align-middle" /> /{' '}
							<ShortcutKeys theme={theme} keys={['Shift', 'Enter']} className="align-middle" />.
						</p>
					</div>
				</section>

				{/* Keyboard shortcuts */}
				<section>
					<div className={sectionHeaderClass}>
						<Keyboard className="w-5 h-5" style={{ color: theme.colors.accent }} />
						<h3 className="font-bold">Keyboard Shortcuts</h3>
					</div>
					<div className={sectionContentClass} style={{ color: theme.colors.textDim }}>
						<div
							className="rounded border overflow-hidden"
							style={{ borderColor: theme.colors.border }}
						>
							{(
								[
									[shortcuts.directorNotes?.keys ?? [], "Open Director's Notes"],
									[
										[
											['Meta', 'Shift', '['],
											['Meta', 'Shift', ']'],
										],
										'Switch between tabs',
									],
									[['Meta', 'f'], 'Search / filter entries'],
									[[['ArrowUp'], ['ArrowDown']], 'Navigate entry list'],
									[['Enter'], 'Open entry detail'],
									[['Escape'], 'Close search, then close modal'],
								] as [ShortcutChords, string][]
							).map(([keys, desc], i) => (
								<div
									key={desc}
									className="flex items-center gap-3 px-3 py-2 text-sm"
									style={{
										borderTop: i > 0 ? `1px solid ${theme.colors.border}` : undefined,
										backgroundColor: i % 2 === 0 ? 'transparent' : theme.colors.bgActivity + '40',
									}}
								>
									<span className="shrink-0 min-w-[140px]">
										<ShortcutKeys theme={theme} keys={keys} size="md" />
									</span>
									<span>{desc}</span>
								</div>
							))}
						</div>
					</div>
				</section>

				{/* From the CLI */}
				<section>
					<div className={sectionHeaderClass}>
						<Terminal className="w-5 h-5" style={{ color: theme.colors.accent }} />
						<h3 className="font-bold">From the CLI</h3>
					</div>
					<div className={sectionContentClass} style={{ color: theme.colors.textDim }}>
						<p>
							Pull the same unified history and AI synopsis from your terminal with{' '}
							<code className={codeClass} style={{ backgroundColor: theme.colors.bgActivity }}>
								maestro-cli director-notes
							</code>
							- great for scripts, cron jobs, or piping into your own tooling.
						</p>
						<div
							className="rounded border p-3 font-mono text-xs-plus space-y-1.5"
							style={{
								borderColor: theme.colors.border,
								backgroundColor: theme.colors.bgActivity,
								color: theme.colors.textMain,
							}}
						>
							<div>
								<span style={{ color: theme.colors.textDim }}>
									# Markdown recap of the last day
								</span>
							</div>
							<div>maestro-cli director-notes history -f markdown -d 1</div>
							<div className="pt-1">
								<span style={{ color: theme.colors.textDim }}>
									# Weekly report → dated markdown file
								</span>
							</div>
							<div>maestro-cli director-notes synopsis -d 7 -f markdown \</div>
							<div>{'  > ~/maestro-weekly-$(date +%Y-%m-%d).md'}</div>
						</div>
						<p>
							Schedule it with{' '}
							<code className={codeClass} style={{ backgroundColor: theme.colors.bgActivity }}>
								cron
							</code>
							{maestroCueEnabled ? ', ' : ' or '}
							<code className={codeClass} style={{ backgroundColor: theme.colors.bgActivity }}>
								launchd
							</code>
							{maestroCueEnabled && ', or Maestro Cue'} to wake up to a fresh weekly report every
							Monday.{' '}
							<code className={codeClass} style={{ backgroundColor: theme.colors.bgActivity }}>
								history
							</code>{' '}
							works offline;{' '}
							<code className={codeClass} style={{ backgroundColor: theme.colors.bgActivity }}>
								synopsis
							</code>{' '}
							needs the desktop app running.
						</p>
					</div>
				</section>
			</div>
		</div>
	);
});
