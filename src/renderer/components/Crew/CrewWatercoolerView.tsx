/**
 * CrewWatercoolerView - Surface 3 ("Team Management & Watercooler").
 *
 * Implements:
 * - Global Banter Level `<SegmentedControl>` (`Off | Playful | Unhinged-Lite`) with clear
 *   `$0 deterministic default` disclosure and auto-suppress-on-error indicator.
 * - Tasteful playful/trolling actions:
 *   - Desk Poke / Vibe Check (`poke`)
 *   - Roast My Diff / Roast a Teammate (`roast`)
 *   - Mock 1-on-1 PIP Card (`pip`, explicitly badged `Watercooler · Just for Fun · Non-VV`)
 *   - Coffee Run / Pep Talk (`hype`)
 *   - Manager Stamp & Kudos (`MVP | Needs Coffee | On Watch | Promoted` + sticky note, Non-VV)
 * - Passive Watercooler feed (<= 280-char plain text, zero modal hijacking, INV-CREW-FUN-01).
 */

import { useMemo, useState } from 'react';
import {
	AlertTriangle,
	Award,
	Coffee,
	FileWarning,
	Flame,
	MessageSquare,
	ShieldOff,
	Sparkles,
} from 'lucide-react';
import type { Theme } from '../../types';
import type {
	CrewBanterEvent,
	CrewBanterKind,
	CrewBanterLevel,
	CrewPersonaProfile,
	CrewRosterAction,
} from '../../../shared/crew/types';
import {
	CREW_BUILTIN_PERSONA_CATALOG,
	MAX_BANTER_CHARS,
	MAX_COMMENDATION_CHARS,
} from '../../../shared/crew/constants';
import { formatRelativeTime } from '../../../shared/formatters';
import { SegmentedControl } from '../ui/SegmentedControl';
import { useCrewStore } from '../../stores/crewStore';
import {
	CrewAvatar,
	getCrewSemanticColor,
	getPersonaSubtitle,
	sanitizeBoardDisplayText,
} from './crewTheme';

export interface CrewWatercoolerViewProps {
	theme: Theme;
	colorBlindMode: boolean;
	/** Optional overrides for isolated unit testing. */
	banterLevelOverride?: CrewBanterLevel;
	rosterOverride?: CrewPersonaProfile[];
	banterHistoryOverride?: CrewBanterEvent[];
	autoSuppressedOverride?: boolean;
	onBanterLevelChange?: (level: CrewBanterLevel) => Promise<unknown> | void;
	onTriggerBanter?: (
		kind: CrewBanterKind,
		personaId?: string,
		targetPersonaId?: string
	) => Promise<CrewBanterEvent | null> | void;
	onAwardKudos?: (action: CrewRosterAction) => Promise<unknown> | void;
}

type ManagerStampChoice = 'MVP' | 'Needs Coffee' | 'On Watch' | 'Promoted';

export function CrewWatercoolerView({
	theme,
	colorBlindMode,
	banterLevelOverride,
	rosterOverride,
	banterHistoryOverride,
	autoSuppressedOverride,
	onBanterLevelChange,
	onTriggerBanter,
	onAwardKudos,
}: CrewWatercoolerViewProps) {
	const storeSettings = useCrewStore((s) => s.settings);
	const storeRoster = useCrewStore((s) => s.roster);
	const storeTasks = useCrewStore((s) => s.tasks);
	const storeHistory = useCrewStore((s) => s.banterHistory);
	const storeUpdateSettings = useCrewStore((s) => s.updateSettings);
	const storeTriggerBanter = useCrewStore((s) => s.triggerBanter);
	const storeApplyRosterAction = useCrewStore((s) => s.applyRosterAction);

	const banterLevel: CrewBanterLevel =
		banterLevelOverride ?? storeSettings?.defaultBanterLevel ?? 'playful';

	const effectiveRoster: CrewPersonaProfile[] = useMemo(() => {
		if (rosterOverride) return rosterOverride;
		if (storeRoster.length > 0) return storeRoster;
		return CREW_BUILTIN_PERSONA_CATALOG.map((entry, idx) => ({
			id: entry.id,
			handle: entry.handle,
			displayName: entry.displayName,
			version: 'catalog',
			kind: entry.kind,
			squad: entry.squad,
			roleSummary: entry.roleSummary,
			wireEnvelope: entry.wireEnvelope,
			storeFile: entry.storeFile,
			skills: [entry.id],
			gates: [...entry.gates],
			pushbackDomain: entry.pushbackDomain,
			alterEgos: entry.alterEgos.map((a) => ({ ...a })),
			activeAlterEgoId: entry.alterEgos[0]?.id ?? null,
			avatarDataUrl: null,
			accentColor: String(idx),
			installed: false,
			hired: false,
			engagementStatus: 'idle',
			rigorLevel: 'full',
			banterLevel: 'playful',
			nickname: null,
			source: 'builtin_fallback',
		}));
	}, [rosterOverride, storeRoster]);

	const banterHistory = banterHistoryOverride ?? storeHistory;

	const autoSuppressed =
		autoSuppressedOverride ??
		storeTasks.some((t) => t.status === 'blocked' || t.status === 'failed');

	const [selectedPersonaId, setSelectedPersonaId] = useState<string>(
		() => effectiveRoster[0]?.id ?? 'edgelord'
	);
	const [roastTargetId, setRoastTargetId] = useState<string>('diff');
	const [kudosStamp, setKudosStamp] = useState<ManagerStampChoice>('MVP');
	const [kudosNote, setKudosNote] = useState('');
	const [latestCard, setLatestCard] = useState<CrewBanterEvent | null>(null);
	const [busyKind, setBusyKind] = useState<CrewBanterKind | null>(null);
	const [kudosSavedMessage, setKudosSavedMessage] = useState<string | null>(null);

	const activePersona =
		effectiveRoster.find((p) => p.id === selectedPersonaId) ?? effectiveRoster[0];

	const handleLevelChange = (next: CrewBanterLevel) => {
		if (onBanterLevelChange) {
			void onBanterLevelChange(next);
		} else {
			void storeUpdateSettings({ defaultBanterLevel: next });
		}
	};

	const handleBanterAction = async (kind: CrewBanterKind) => {
		if (banterLevel === 'off' || busyKind) return;
		setBusyKind(kind);
		try {
			const target = kind === 'roast' && roastTargetId !== 'diff' ? roastTargetId : undefined;
			const result = onTriggerBanter
				? await onTriggerBanter(kind, activePersona?.id, target)
				: await storeTriggerBanter(kind, activePersona?.id, target);
			if (result) {
				setLatestCard(result);
			}
		} finally {
			setBusyKind(null);
		}
	};

	const handleSubmitKudos = async () => {
		const trimmed = kudosNote.trim().slice(0, MAX_COMMENDATION_CHARS);
		if (!trimmed || !activePersona) return;
		const action: CrewRosterAction = {
			action: 'kudos',
			personaId: activePersona.id,
			note: trimmed,
			stamp: kudosStamp,
		};
		if (onAwardKudos) await onAwardKudos(action);
		else await storeApplyRosterAction(action);
		setKudosNote('');
		setKudosSavedMessage(`Awarded "${kudosStamp}" kudos (Non-VV) to ${activePersona.displayName}.`);
	};

	const warningColor = getCrewSemanticColor('warning', theme, colorBlindMode);
	const successColor = getCrewSemanticColor('success', theme, colorBlindMode);

	return (
		<div
			className="flex flex-col gap-4 p-4 overflow-y-auto h-full"
			data-testid="crew-watercooler-view"
		>
			{/* Global Banter Level Bar + $0 Disclosure + Auto-Suppress Indicator */}
			<section
				aria-label="Banter Level and guardrails"
				className="rounded-lg border p-3.5 space-y-2.5"
				style={{
					backgroundColor: theme.colors.bgSidebar,
					borderColor: theme.colors.border,
				}}
			>
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="space-y-0.5">
						<div className="flex items-center gap-2">
							<Coffee
								className="w-4 h-4 shrink-0"
								style={{ color: theme.colors.accent }}
								aria-hidden="true"
							/>
							<h2 className="text-sm font-semibold" style={{ color: theme.colors.textMain }}>
								Watercooler &amp; Team Morale
							</h2>
							<span
								className="text-2xs px-1.5 py-0.5 rounded border font-medium"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
									color: theme.colors.textDim,
								}}
								data-testid="crew-watercooler-cost-disclosure"
							>
								$0 deterministic default · Non-VV
							</span>
						</div>
						<p className="text-xs" style={{ color: theme.colors.textDim }}>
							Strictly read-only telemetry banter capped at {MAX_BANTER_CHARS} chars. Never mutates
							audited VV, prompts, or workspace files.
						</p>
					</div>

					<SegmentedControl<CrewBanterLevel>
						value={banterLevel}
						onChange={handleLevelChange}
						theme={theme}
						ariaLabel="Global Banter Level"
						testId="crew-banter-level"
						options={[
							{ value: 'off', label: 'Off' },
							{ value: 'playful', label: 'Playful' },
							{ value: 'unhinged-lite', label: 'Unhinged-Lite' },
						]}
					/>
				</div>

				{autoSuppressed && (
					<div
						className="flex items-center gap-2 px-3 py-1.5 rounded border text-xs"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: warningColor,
							color: warningColor,
						}}
						data-testid="crew-watercooler-auto-suppressed"
					>
						<AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
						<span>
							Auto-suppressed on error: passive watercooler pills stay quiet while a Crew task is
							blocked or failing.
						</span>
					</div>
				)}
			</section>

			{/* Persona Picker + Playful Actions */}
			<div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
				<section
					aria-label="Playful team actions"
					className="lg:col-span-7 rounded-lg border p-3.5 space-y-3"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
					}}
				>
					<div className="flex flex-wrap items-center justify-between gap-2">
						<h3
							className="text-xs font-semibold uppercase tracking-wide"
							style={{ color: theme.colors.textDim }}
						>
							Studio Interactions
						</h3>
						{activePersona && (
							<div className="flex items-center gap-2">
								<CrewAvatar
									profile={activePersona}
									theme={theme}
									colorBlindMode={colorBlindMode}
									size={24}
								/>
								<select
									value={activePersona.id}
									onChange={(e) => setSelectedPersonaId(e.target.value)}
									aria-label="Select Crew persona"
									className="px-2 py-1 rounded border text-xs"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
									data-testid="crew-watercooler-persona-select"
								>
									{effectiveRoster.map((p) => (
										<option key={p.id} value={p.id}>
											{p.displayName} ({getPersonaSubtitle(p)})
										</option>
									))}
								</select>
							</div>
						)}
					</div>

					{banterLevel === 'off' ? (
						<div
							className="rounded border p-4 flex items-center gap-2.5 text-xs"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: theme.colors.border,
								color: theme.colors.textDim,
							}}
							data-testid="crew-watercooler-off-notice"
						>
							<ShieldOff className="w-4 h-4 shrink-0" aria-hidden="true" />
							<span>
								Banter Level is set to Off (All Business). Switch to Playful or Unhinged-Lite to
								enable Desk Pokes, Diff Roasts, Mock PIP Cards, and Coffee Runs.
							</span>
						</div>
					) : (
						<div className="space-y-3">
							<div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
								<button
									type="button"
									onClick={() => void handleBanterAction('poke')}
									disabled={busyKind !== null}
									className="flex items-center gap-2 px-3 py-2 rounded border text-left text-xs transition-opacity hover:opacity-90 disabled:opacity-50"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
									data-testid="crew-action-poke"
								>
									<MessageSquare
										className="w-4 h-4 shrink-0"
										style={{ color: theme.colors.accent }}
										aria-hidden="true"
									/>
									<div>
										<div className="font-semibold">Desk Poke / Vibe Check</div>
										<div className="text-2xs" style={{ color: theme.colors.textDim }}>
											Live state-aware quip ($0)
										</div>
									</div>
								</button>

								<button
									type="button"
									onClick={() => void handleBanterAction('hype')}
									disabled={busyKind !== null}
									className="flex items-center gap-2 px-3 py-2 rounded border text-left text-xs transition-opacity hover:opacity-90 disabled:opacity-50"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
									data-testid="crew-action-hype"
								>
									<Coffee
										className="w-4 h-4 shrink-0"
										style={{ color: successColor }}
										aria-hidden="true"
									/>
									<div>
										<div className="font-semibold">Coffee Run / Pep Talk</div>
										<div className="text-2xs" style={{ color: theme.colors.textDim }}>
											Send espresso morale ping ($0)
										</div>
									</div>
								</button>

								<button
									type="button"
									onClick={() => void handleBanterAction('pip')}
									disabled={busyKind !== null}
									className="flex items-center gap-2 px-3 py-2 rounded border text-left text-xs transition-opacity hover:opacity-90 disabled:opacity-50"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
									data-testid="crew-action-pip"
								>
									<FileWarning
										className="w-4 h-4 shrink-0"
										style={{ color: warningColor }}
										aria-hidden="true"
									/>
									<div>
										<div className="font-semibold">Mock 1-on-1 PIP Card</div>
										<div className="text-2xs" style={{ color: theme.colors.textDim }}>
											Watercooler · Just for Fun · Non-VV
										</div>
									</div>
								</button>

								<div
									className="flex flex-col gap-1.5 px-3 py-2 rounded border"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
									}}
								>
									<div className="flex items-center justify-between gap-2">
										<button
											type="button"
											onClick={() => void handleBanterAction('roast')}
											disabled={busyKind !== null}
											className="inline-flex items-center gap-1.5 text-xs font-semibold disabled:opacity-50"
											style={{ color: theme.colors.textMain }}
											data-testid="crew-action-roast"
										>
											<Flame
												className="w-4 h-4 shrink-0"
												style={{ color: warningColor }}
												aria-hidden="true"
											/>
											Roast My Diff / Teammate
										</button>
									</div>
									<select
										value={roastTargetId}
										onChange={(e) => setRoastTargetId(e.target.value)}
										aria-label="Roast target"
										className="px-2 py-0.5 rounded border text-2xs"
										style={{
											backgroundColor: theme.colors.bgMain,
											borderColor: theme.colors.border,
											color: theme.colors.textDim,
										}}
									>
										<option value="diff">Target: Active Workspace Diff</option>
										{effectiveRoster
											.filter((p) => p.id !== activePersona?.id)
											.map((p) => (
												<option key={p.id} value={p.id}>
													Target: {p.displayName}
												</option>
											))}
									</select>
								</div>
							</div>

							{/* Latest Card Display */}
							{latestCard && (
								<div
									className="rounded-lg border p-3 space-y-1.5"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor: theme.colors.accent,
									}}
									role="status"
									data-testid="crew-watercooler-latest-card"
								>
									<div className="flex flex-wrap items-center justify-between gap-2 text-2xs">
										<span className="font-semibold" style={{ color: theme.colors.textMain }}>
											{sanitizeBoardDisplayText(latestCard.promptLabel)}
										</span>
										<span
											className="px-1.5 py-0.5 rounded border font-medium"
											style={{
												backgroundColor: theme.colors.bgActivity,
												borderColor: theme.colors.border,
												color: theme.colors.textDim,
											}}
											data-testid="crew-pip-non-vv-badge"
										>
											Watercooler · Just for Fun · Non-VV
										</span>
									</div>
									<p className="text-xs leading-relaxed" style={{ color: theme.colors.textMain }}>
										{sanitizeBoardDisplayText(latestCard.reply).slice(0, MAX_BANTER_CHARS)}
									</p>
								</div>
							)}
						</div>
					)}
				</section>

				{/* Manager Stamp & Kudos (Non-VV) */}
				<section
					aria-label="Manager Stamp and Kudos (Non-VV)"
					className="lg:col-span-5 rounded-lg border p-3.5 space-y-3"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
						borderStyle: 'dashed',
					}}
					data-testid="crew-watercooler-kudos-panel"
				>
					<div className="flex items-center justify-between gap-2">
						<div className="flex items-center gap-1.5">
							<Award
								className="w-4 h-4"
								style={{ color: theme.colors.accent }}
								aria-hidden="true"
							/>
							<h3
								className="text-xs font-semibold uppercase tracking-wide"
								style={{ color: theme.colors.textMain }}
							>
								Manager Stamp &amp; Kudos
							</h3>
						</div>
						<span
							className="text-2xs px-1.5 py-0.5 rounded border"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: theme.colors.border,
								color: theme.colors.textDim,
							}}
						>
							Non-VV
						</span>
					</div>

					<SegmentedControl<ManagerStampChoice>
						value={kudosStamp}
						onChange={setKudosStamp}
						theme={theme}
						ariaLabel="Manager Stamp"
						testId="crew-kudos-stamp"
						options={[
							{ value: 'MVP', label: 'MVP' },
							{ value: 'Needs Coffee', label: 'Needs Coffee', shortLabel: 'Coffee' },
							{ value: 'On Watch', label: 'On Watch', shortLabel: 'Watch' },
							{ value: 'Promoted', label: 'Promoted' },
						]}
					/>

					<textarea
						rows={2}
						value={kudosNote}
						maxLength={MAX_COMMENDATION_CHARS}
						onChange={(e) => setKudosNote(e.target.value)}
						placeholder={
							activePersona
								? `Sticky note for ${activePersona.displayName} (never alters VV)...`
								: 'Sticky note...'
						}
						aria-label="Manager kudos sticky note"
						className="w-full rounded border px-2.5 py-1.5 text-xs resize-none"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
						data-testid="crew-kudos-note-input"
					/>

					<div className="flex items-center justify-between gap-2">
						<span className="text-2xs tabular-nums" style={{ color: theme.colors.textDim }}>
							{kudosNote.length}/{MAX_COMMENDATION_CHARS}
						</span>
						<button
							type="button"
							onClick={() => void handleSubmitKudos()}
							disabled={!kudosNote.trim()}
							className="inline-flex items-center gap-1 px-3 py-1.5 rounded text-xs font-medium disabled:opacity-40"
							style={{
								backgroundColor: theme.colors.accent,
								color: theme.colors.accentForeground,
							}}
							data-testid="crew-kudos-submit-btn"
						>
							<Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
							Award Stamp
						</button>
					</div>

					{kudosSavedMessage && (
						<div className="text-2xs" style={{ color: successColor }} role="status">
							{kudosSavedMessage}
						</div>
					)}
				</section>
			</div>

			{/* Passive Watercooler Feed (capped to last 25, <=280 chars plain text, zero modal hijacking) */}
			<section
				aria-label="Watercooler feed"
				className="rounded-lg border p-3.5 space-y-2"
				style={{
					backgroundColor: theme.colors.bgSidebar,
					borderColor: theme.colors.border,
				}}
				data-testid="crew-watercooler-feed"
			>
				<div className="flex items-center justify-between">
					<h3
						className="text-xs font-semibold uppercase tracking-wide"
						style={{ color: theme.colors.textDim }}
					>
						Watercooler Feed (Latest {Math.min(25, banterHistory.length)})
					</h3>
					<span className="text-2xs" style={{ color: theme.colors.textDim }}>
						Plain text · max {MAX_BANTER_CHARS} chars
					</span>
				</div>

				{banterHistory.length === 0 ? (
					<p className="text-xs py-2" style={{ color: theme.colors.textDim }}>
						No watercooler entries yet. Trigger a Desk Poke, Diff Roast, Coffee Run, or Mock PIP
						above.
					</p>
				) : (
					<ul className="space-y-1.5">
						{banterHistory.slice(0, 25).map((item) => {
							const safeReply = sanitizeBoardDisplayText(item.reply).slice(0, MAX_BANTER_CHARS);
							return (
								<li
									key={item.banterId}
									className="rounded border px-3 py-2 text-xs space-y-1"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor: theme.colors.border,
									}}
								>
									<div className="flex flex-wrap items-center justify-between gap-2 text-2xs">
										<span className="font-semibold" style={{ color: theme.colors.textMain }}>
											{item.personaId} · {item.kind.toUpperCase()}
										</span>
										<div
											className="flex items-center gap-2"
											style={{ color: theme.colors.textDim }}
										>
											<span>
												{item.mode === 'ai_spiced' ? 'AI-spiced' : '$0 deterministic'} · Non-VV
											</span>
											<span className="tabular-nums">{formatRelativeTime(item.createdAtMs)}</span>
										</div>
									</div>
									<p style={{ color: theme.colors.textMain }}>{safeReply}</p>
								</li>
							);
						})}
					</ul>
				)}
			</section>
		</div>
	);
}
