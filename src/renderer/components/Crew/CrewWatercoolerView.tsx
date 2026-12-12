/**
 * CrewWatercoolerView - Surface 3 ("Watercooler & Persona Lounge").
 *
 * Designed for genuine rapport-building with your Crew personas:
 * - Interactive Coffee Chat with any Crew persona (grounded in their real alter-ego,
 *   roleSummary, signature gates, pushback domain, SKILL.md voice, and conversation memory).
 * - Automatically uses Local Inference (Ollama) or zero-tool CLI synthesis when configured,
 *   with rich topic-aware persona voice fallback when offline.
 * - Clickable "Meet the Persona" intro card + conversation starters + optional teammate
 *   roundtable chime-in so users learn how personas think and collaborate.
 * - Compact quick studio interactions (`Desk Poke`, `Coffee Run`, `Roast`, `Mock PIP`) and
 *   Manager Stamp & Kudos strictly isolated under `INV-CREW-FUN-01` (Non-VV, read-only).
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
	AlertTriangle,
	Award,
	Coffee,
	Cpu,
	Eye,
	FileWarning,
	Flame,
	Loader2,
	MessageSquare,
	Send,
	ShieldCheck,
	ShieldOff,
	Sparkles,
	Users,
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
	MAX_WATERCOOLER_CHAT_CHARS,
} from '../../../shared/crew/constants';
import { formatRelativeTime } from '../../../shared/formatters';
import { SegmentedControl } from '../ui/SegmentedControl';
import { useCrewStore } from '../../stores/crewStore';
import { getModalActions } from '../../stores/modalStore';
import {
	CrewAvatar,
	getCrewSemanticColor,
	getCrewSemanticTextColor,
	getPersonaSubtitle,
	sanitizeBoardDisplayText,
} from './crewTheme';
import { AA_CONTRAST, readableTextOn, transparentize } from '../../../shared/colorContrast';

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
		targetPersonaId?: string,
		userMessage?: string
	) => Promise<CrewBanterEvent | null> | void;
	onAwardKudos?: (action: CrewRosterAction) => Promise<unknown> | void;
}

type ManagerStampChoice = 'MVP' | 'Needs Coffee' | 'On Watch' | 'Promoted';

const CONVERSATION_STARTERS: ReadonlyArray<{ label: string; prompt: string }> = [
	{
		label: 'Introduce yourself',
		prompt: 'Introduce yourself - what is your superpower and when should I call you in?',
	},
	{
		label: 'What triggers your pushback?',
		prompt: 'What makes you push back or block my work, and what do you look for first?',
	},
	{
		label: 'How to pass Round 1',
		prompt: 'How should I prep my code or plan so you sign off cleanly on Round 1?',
	},
	{
		label: 'Who do you clash with?',
		prompt: 'Who on the Crew do you butt heads with most, and why is that tension useful?',
	},
];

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
	const storeLoadBanterHistory = useCrewStore((s) => s.loadBanterHistory);
	const selectedPeerId = useCrewStore((s) => s.selectedPeerId);
	const federationPeers = useCrewStore((s) => s.federationPeers);
	const selectFederationPeer = useCrewStore((s) => s.selectFederationPeer);
	const isViewingHostedPeer = Boolean(selectedPeerId);
	const selectedHostedPeer = useMemo(
		() => federationPeers.find((p) => p.peerId === selectedPeerId) ?? null,
		[federationPeers, selectedPeerId]
	);

	const banterLevel: CrewBanterLevel =
		banterLevelOverride ?? storeSettings?.defaultBanterLevel ?? 'playful';

	const localInferenceActive =
		storeSettings?.localInference?.enabled === true &&
		Boolean(storeSettings.localInference.model?.trim());
	const aiSpicedBanterEnabled = storeSettings?.banterMode === 'ai_spiced';
	const configuredCliProvider = storeSettings?.spotlightProvider?.trim() || 'auto';
	const cliProviderLabel =
		configuredCliProvider === 'auto'
			? 'configured CLI AI provider (zero-tool)'
			: `${configuredCliProvider} CLI provider (zero-tool)`;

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
	const [coHostId, setCoHostId] = useState<string>('none');
	const [roastTargetId, setRoastTargetId] = useState<string>('diff');
	const [chatDraft, setChatDraft] = useState('');
	const [chatError, setChatError] = useState<string | null>(null);
	const [failedChatRetry, setFailedChatRetry] = useState<{
		overrideMessage?: string;
		speakerOverrideId?: string;
	} | null>(null);
	const [kudosStamp, setKudosStamp] = useState<ManagerStampChoice>('MVP');
	const [kudosNote, setKudosNote] = useState('');
	const [kudosTaskId, setKudosTaskId] = useState<string>('');
	const [latestCard, setLatestCard] = useState<CrewBanterEvent | null>(null);
	const [localThreadExtras, setLocalThreadExtras] = useState<CrewBanterEvent[]>([]);
	const [busyKind, setBusyKind] = useState<CrewBanterKind | null>(null);
	const [kudosSubmitting, setKudosSubmitting] = useState(false);
	const [kudosSavedMessage, setKudosSavedMessage] = useState<string | null>(null);
	const [kudosErrorMessage, setKudosErrorMessage] = useState<string | null>(null);
	const [showAllLoungeHistory, setShowAllLoungeHistory] = useState(false);
	const chatEndRef = useRef<HTMLDivElement | null>(null);

	useEffect(() => {
		if (!banterHistoryOverride && !isViewingHostedPeer) {
			void storeLoadBanterHistory(undefined, 50);
		}
	}, [banterHistoryOverride, isViewingHostedPeer, storeLoadBanterHistory]);

	const activePersona =
		effectiveRoster.find((p) => p.id === selectedPersonaId) ?? effectiveRoster[0];
	const coHostPersona =
		coHostId !== 'none' && coHostId !== activePersona?.id
			? (effectiveRoster.find((p) => p.id === coHostId) ?? null)
			: null;

	// Build task options for the active persona (persona's own runs first, then other recent tasks)
	const awardTaskOptions = useMemo(() => {
		const pid = activePersona?.id.toLowerCase() ?? '';
		const owned: typeof storeTasks = [];
		const other: typeof storeTasks = [];
		for (const t of storeTasks) {
			if (pid && t.engagedPersonaIds.some((id) => id.toLowerCase() === pid)) {
				owned.push(t);
			} else {
				other.push(t);
			}
		}
		return [...owned, ...other];
	}, [activePersona?.id, storeTasks]);

	// Reset kudos form inputs, confirmation/error receipt, and default task when switching personas.
	const prevActivePersonaIdRef = useRef<string | undefined>(activePersona?.id);
	const activePersonaIdRef = useRef<string | undefined>(activePersona?.id);
	activePersonaIdRef.current = activePersona?.id;
	const kudosFormOwnerRef = useRef(0);
	const kudosSubmitReqIdRef = useRef(0);

	useEffect(() => {
		const nextPersonaId = activePersona?.id;
		const personaChanged = prevActivePersonaIdRef.current !== nextPersonaId;
		if (personaChanged) {
			prevActivePersonaIdRef.current = nextPersonaId;
			kudosFormOwnerRef.current += 1;
			setKudosNote('');
			setKudosStamp('MVP');
			setKudosSavedMessage(null);
			setKudosErrorMessage(null);
			setKudosSubmitting(false);
			setChatError(null);
			setFailedChatRetry(null);
			const pid = nextPersonaId?.toLowerCase() ?? '';
			const firstOwned = awardTaskOptions.find((t) =>
				t.engagedPersonaIds.some((id) => id.toLowerCase() === pid)
			);
			setKudosTaskId(firstOwned?.taskId ?? '');
			return;
		}
		if (kudosTaskId && awardTaskOptions.some((t) => t.taskId === kudosTaskId)) return;
		const pid = nextPersonaId?.toLowerCase() ?? '';
		const firstOwned = awardTaskOptions.find((t) =>
			t.engagedPersonaIds.some((id) => id.toLowerCase() === pid)
		);
		setKudosTaskId(firstOwned?.taskId ?? '');
	}, [activePersona?.id, awardTaskOptions, kudosTaskId]);

	const personaLookup = useMemo(
		() => new Map(effectiveRoster.map((p) => [p.id, p])),
		[effectiveRoster]
	);

	// Merge persisted history with any test-injected callback results not backed by store
	const combinedHistory = useMemo(() => {
		const seen = new Set<string>();
		const out: CrewBanterEvent[] = [];
		for (const item of [...localThreadExtras, ...banterHistory]) {
			if (seen.has(item.banterId)) continue;
			seen.add(item.banterId);
			out.push(item);
		}
		return out.sort((a, b) => b.createdAtMs - a.createdAtMs);
	}, [banterHistory, localThreadExtras]);

	// Chronological conversation thread for the currently selected persona (and optional co-host)
	const activeThread = useMemo(() => {
		if (!activePersona) return [];
		return combinedHistory
			.filter(
				(item) =>
					item.personaId === activePersona.id ||
					(coHostPersona !== null && item.personaId === coHostPersona.id)
			)
			.slice(0, 20)
			.reverse();
	}, [activePersona, coHostPersona, combinedHistory]);

	useEffect(() => {
		if (chatEndRef.current && typeof chatEndRef.current.scrollIntoView === 'function') {
			chatEndRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
		}
	}, [activeThread.length]);

	const handleLevelChange = (next: CrewBanterLevel) => {
		if (isViewingHostedPeer) return;
		if (onBanterLevelChange) {
			void onBanterLevelChange(next);
		} else {
			void storeUpdateSettings({ defaultBanterLevel: next });
		}
	};

	const handleBanterAction = async (kind: CrewBanterKind) => {
		if (isViewingHostedPeer || banterLevel === 'off' || busyKind) return;
		setBusyKind(kind);
		try {
			const target = kind === 'roast' && roastTargetId !== 'diff' ? roastTargetId : undefined;
			const result = onTriggerBanter
				? await onTriggerBanter(kind, activePersona?.id, target)
				: await storeTriggerBanter(kind, activePersona?.id, target, localInferenceActive);
			if (result) {
				setLatestCard(result);
				if (onTriggerBanter) {
					setLocalThreadExtras((prev) => [result, ...prev]);
				}
			}
		} finally {
			setBusyKind(null);
		}
	};

	const handleSendChat = async (overrideMessage?: string, speakerOverrideId?: string) => {
		if (isViewingHostedPeer) return;
		const message = (overrideMessage ?? chatDraft).trim();
		if (!message || banterLevel === 'off' || busyKind || !activePersona) return;
		const speakerId = speakerOverrideId ?? activePersona.id;
		const peerTargetId =
			speakerOverrideId && speakerOverrideId !== activePersona.id
				? activePersona.id
				: coHostPersona?.id;
		setChatError(null);
		setFailedChatRetry(null);
		setBusyKind('watercooler');
		try {
			const result = onTriggerBanter
				? await onTriggerBanter('watercooler', speakerId, peerTargetId, message)
				: await storeTriggerBanter('watercooler', speakerId, peerTargetId, true, message);
			if (result) {
				if (!overrideMessage) {
					setChatDraft('');
				}
				setLatestCard(result);
				if (onTriggerBanter) {
					setLocalThreadExtras((prev) => [result, ...prev]);
				}
			} else {
				const errMsg = onTriggerBanter
					? 'Could not send message. Please try again.'
					: (useCrewStore.getState().error ?? 'Could not send message. Please try again.');
				setChatError(sanitizeBoardDisplayText(errMsg));
				setFailedChatRetry({ overrideMessage, speakerOverrideId });
			}
		} catch (err) {
			const errMsg =
				err instanceof Error ? err.message : 'Could not send message. Please try again.';
			setChatError(sanitizeBoardDisplayText(errMsg));
			setFailedChatRetry({ overrideMessage, speakerOverrideId });
		} finally {
			setBusyKind(null);
		}
	};

	const handleSubmitKudos = async () => {
		if (isViewingHostedPeer) return;
		const trimmed = kudosNote.trim().slice(0, MAX_COMMENDATION_CHARS);
		if (!trimmed || !activePersona || kudosSubmitting) return;
		const selectedTask = awardTaskOptions.find((t) => t.taskId === kudosTaskId) ?? null;
		const ownerToken = kudosFormOwnerRef.current;
		const reqId = ++kudosSubmitReqIdRef.current;
		const submitPersonaId = activePersona.id;
		const submitPersonaName = activePersona.displayName;
		const submitStamp = kudosStamp;
		const ownsCurrentForm = () =>
			kudosFormOwnerRef.current === ownerToken &&
			kudosSubmitReqIdRef.current === reqId &&
			activePersonaIdRef.current === submitPersonaId;
		const action: CrewRosterAction = {
			action: 'kudos',
			personaId: submitPersonaId,
			note: trimmed,
			stamp: submitStamp,
			...(selectedTask
				? {
						taskId: selectedTask.taskId,
						taskTitle: selectedTask.title,
						workspaceHash: selectedTask.workspaceHash,
					}
				: {}),
		};
		setKudosSubmitting(true);
		setKudosErrorMessage(null);
		setKudosSavedMessage(null);
		try {
			let updatedProfile: CrewPersonaProfile | null | void = undefined;
			if (onAwardKudos) {
				const callbackRes = await onAwardKudos(action);
				if (!ownsCurrentForm()) return;
				if (callbackRes === null || callbackRes === false) {
					setKudosErrorMessage('Could not save award. Please try again.');
					return;
				}
				if (callbackRes && typeof callbackRes === 'object' && 'id' in callbackRes) {
					updatedProfile = callbackRes as CrewPersonaProfile;
				}
			} else {
				updatedProfile = await storeApplyRosterAction(action);
				if (!ownsCurrentForm()) return;
				if (!updatedProfile) {
					const errMsg = useCrewStore.getState().error ?? 'Could not save award. Please try again.';
					setKudosErrorMessage(`Award not saved: ${sanitizeBoardDisplayText(errMsg)}`);
					return;
				}
			}
			setKudosNote('');
			const receipt = updatedProfile?.lastRewardReinforcement ?? null;
			const taskSuffix = selectedTask
				? ` for "${sanitizeBoardDisplayText(selectedTask.title)}"`
				: '';
			const learnSuffix = receipt ? ` - ${receipt.detail}` : '';
			setKudosSavedMessage(
				`Awarded "${submitStamp}" kudos (Non-VV) to ${submitPersonaName}${taskSuffix}${learnSuffix}.`
			);
		} catch (err) {
			if (!ownsCurrentForm()) return;
			const errMsg = err instanceof Error ? err.message : 'Could not save award. Please try again.';
			setKudosErrorMessage(`Award not saved: ${sanitizeBoardDisplayText(errMsg)}`);
		} finally {
			if (ownsCurrentForm()) {
				setKudosSubmitting(false);
			}
		}
	};

	const warningColor = getCrewSemanticColor('warning', theme, colorBlindMode);
	const successColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const accentColor = getCrewSemanticColor('accent', theme, colorBlindMode);
	const warningText = getCrewSemanticTextColor('warning', theme, colorBlindMode);
	const successText = getCrewSemanticTextColor('success', theme, colorBlindMode);
	const errorText = getCrewSemanticTextColor('error', theme, colorBlindMode);
	const accentText = getCrewSemanticTextColor('accent', theme, colorBlindMode, [
		theme.colors.bgMain,
		theme.colors.bgSidebar,
		theme.colors.bgActivity,
		transparentize(theme.colors.accent, theme.colors.bgMain, 0.18),
	]);
	const primaryBtnText = readableTextOn(theme.colors.bgMain, [accentColor], AA_CONTRAST);

	// Watercooler chat, kudos, and banter settings are strictly local-only.
	// Never load or mutate local lounge state while mirroring a remote Federation peer.
	if (isViewingHostedPeer) {
		const hostLabel = selectedHostedPeer?.hostLabel ?? selectedPeerId ?? 'hosted peer';
		return (
			<div
				className="h-full overflow-y-auto p-4 flex flex-col items-center justify-center"
				style={{
					backgroundColor: theme.colors.bgMain,
					color: theme.colors.textMain,
				}}
				data-testid="crew-watercooler-hosted-unavailable"
			>
				<div
					className="max-w-lg w-full rounded-lg border p-6 text-center flex flex-col items-center gap-3"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
					}}
				>
					<span
						className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-2xs font-semibold"
						style={{
							backgroundColor: theme.colors.bgActivity,
							borderColor: theme.colors.border,
							color: theme.colors.textDim,
						}}
					>
						<Eye className="w-3 h-3" aria-hidden="true" />
						Read-Only Mirror · {hostLabel}
					</span>
					<h3 className="text-sm font-bold" style={{ color: theme.colors.textMain }}>
						Watercooler is local-only
					</h3>
					<p className="text-xs leading-relaxed" style={{ color: theme.colors.textDim }}>
						Hosted on {hostLabel} (read-only mirror). Watercooler chat, kudos, and banter settings
						are only available on the local host and are not mirrored from remote peers.
					</p>
					<button
						type="button"
						onClick={() => void selectFederationPeer(null)}
						className="inline-flex items-center gap-1.5 rounded border px-3 py-1.5 text-xs font-semibold focus-visible:outline-2 focus-visible:outline-offset-2"
						style={{
							backgroundColor: accentColor,
							borderColor: accentColor,
							color: primaryBtnText,
						}}
						data-testid="crew-watercooler-switch-local-btn"
					>
						Switch to Local Host
					</button>
				</div>
			</div>
		);
	}

	return (
		<div
			className="flex flex-col gap-3 p-4 overflow-y-auto h-full"
			data-testid="crew-watercooler-view"
		>
			{/* Global Header Bar + AI Status + Banter Level */}
			<section
				aria-label="Watercooler header and banter level"
				className="rounded-lg border p-3 space-y-2"
				style={{
					backgroundColor: theme.colors.bgSidebar,
					borderColor: theme.colors.border,
				}}
			>
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="space-y-0.5">
						<div className="flex flex-wrap items-center gap-2">
							<Coffee
								className="w-4 h-4 shrink-0"
								style={{ color: theme.colors.accent }}
								aria-hidden="true"
							/>
							<h2 className="text-sm font-semibold" style={{ color: theme.colors.textMain }}>
								Watercooler &amp; Persona Lounge
							</h2>
							<span
								className="inline-flex items-center gap-1 text-2xs px-1.5 py-0.5 rounded border font-medium"
								style={{
									backgroundColor: localInferenceActive
										? theme.colors.accentDim
										: theme.colors.bgMain,
									borderColor: localInferenceActive ? theme.colors.accent : theme.colors.border,
									color: localInferenceActive ? accentText : theme.colors.textDim,
								}}
								data-testid="crew-watercooler-cost-disclosure"
							>
								<Cpu className="w-3 h-3" aria-hidden="true" />
								{localInferenceActive
									? `Local AI (${storeSettings?.localInference?.model}) · Non-VV`
									: aiSpicedBanterEnabled
										? `External CLI AI (${cliProviderLabel}) · Non-VV`
										: 'Quick banter: $0 deterministic default · Chat may use CLI AI · Non-VV'}
							</span>
							{!localInferenceActive && (
								<button
									type="button"
									onClick={() =>
										getModalActions().openSettings('encore', 'encore-crew-local-inference')
									}
									className="text-2xs hover:underline"
									style={{ color: accentText }}
									data-testid="crew-watercooler-local-ai-link"
								>
									Configure Local AI
								</button>
							)}
						</div>
						<p className="text-xs" style={{ color: theme.colors.textDim }}>
							Chat with any persona to learn how they think, what makes them push back, and build
							working rapport. Read-only and never alters VV or workspace files.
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
							color: warningText,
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

			{/* 1-Click Persona Lounge Strip */}
			<section
				aria-label="Choose a persona to chat with"
				className="flex items-center gap-1.5 overflow-x-auto pb-0.5"
				data-testid="crew-watercooler-persona-strip"
			>
				{effectiveRoster.map((persona) => {
					const isSelected = persona.id === activePersona?.id;
					return (
						<button
							key={persona.id}
							type="button"
							onClick={() => setSelectedPersonaId(persona.id)}
							className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border text-xs shrink-0 transition-colors"
							style={{
								backgroundColor: isSelected ? theme.colors.accentDim : theme.colors.bgSidebar,
								borderColor: isSelected ? theme.colors.accent : theme.colors.border,
								color: isSelected
									? getCrewSemanticTextColor('accent', theme, colorBlindMode)
									: theme.colors.textMain,
							}}
							data-testid={`crew-watercooler-persona-pill-${persona.id}`}
						>
							<CrewAvatar
								profile={persona}
								theme={theme}
								colorBlindMode={colorBlindMode}
								size={20}
							/>
							<span className="font-medium">{persona.displayName}</span>
						</button>
					);
				})}
			</section>

			{/* Main 2-Column Layout: Left = Live Coffee Chat (8 cols), Right = Kudos & Lounge Activity (4 cols) */}
			<div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
				<section
					aria-label="Interactive persona coffee chat"
					className="lg:col-span-8 rounded-lg border p-3.5 space-y-3"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
					}}
				>
					{/* Meet <Persona> Profile Header */}
					{activePersona && (
						<div
							className="rounded-md border p-3 space-y-2"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: theme.colors.border,
							}}
							data-testid="crew-watercooler-persona-bio"
						>
							<div className="flex flex-wrap items-start justify-between gap-2">
								<div className="flex items-center gap-2.5 min-w-0">
									<CrewAvatar
										profile={activePersona}
										theme={theme}
										colorBlindMode={colorBlindMode}
										size={36}
									/>
									<div className="min-w-0">
										<div className="flex flex-wrap items-center gap-1.5">
											<span
												className="text-sm font-semibold"
												style={{ color: theme.colors.textMain }}
											>
												{activePersona.displayName}
											</span>
											<span className="text-xs" style={{ color: theme.colors.textDim }}>
												({getPersonaSubtitle(activePersona)})
											</span>
											<span
												className="text-2xs px-1.5 py-0.5 rounded border uppercase tracking-wide"
												style={{
													backgroundColor: theme.colors.bgSidebar,
													borderColor: theme.colors.border,
													color: theme.colors.textDim,
												}}
											>
												{activePersona.squad}
											</span>
										</div>
										<p className="text-xs mt-0.5" style={{ color: theme.colors.textMain }}>
											{activePersona.roleSummary}
										</p>
									</div>
								</div>

								{/* Accessible persona selector + optional co-host peer */}
								<div className="flex flex-wrap items-center gap-1.5 shrink-0">
									<select
										value={activePersona.id}
										onChange={(e) => setSelectedPersonaId(e.target.value)}
										aria-label="Select Crew persona"
										className="px-2 py-1 rounded border text-2xs"
										style={{
											backgroundColor: theme.colors.bgSidebar,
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
									<select
										value={coHostId}
										onChange={(e) => setCoHostId(e.target.value)}
										aria-label="Invite a teammate to join the chat"
										className="px-2 py-1 rounded border text-2xs"
										style={{
											backgroundColor: theme.colors.bgSidebar,
											borderColor: theme.colors.border,
											color: theme.colors.textDim,
										}}
										data-testid="crew-watercooler-cohost-select"
									>
										<option value="none">1-on-1 Chat</option>
										{effectiveRoster
											.filter((p) => p.id !== activePersona.id)
											.map((p) => (
												<option key={p.id} value={p.id}>
													+ Invite {p.displayName}
												</option>
											))}
									</select>
								</div>
							</div>

							<div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-2xs">
								<span
									className="inline-flex items-center gap-1"
									style={{ color: theme.colors.textDim }}
								>
									<ShieldCheck className="w-3 h-3" aria-hidden="true" />
									Gates:
								</span>
								{activePersona.gates.map((gate) => (
									<span
										key={gate}
										className="px-1.5 py-0.5 rounded border font-medium"
										style={{
											backgroundColor: theme.colors.bgSidebar,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}}
									>
										{gate}
									</span>
								))}
								<span className="ml-1" style={{ color: theme.colors.textDim }}>
									· Domain: {activePersona.pushbackDomain.replace(/_/g, ' ')}
								</span>
							</div>
						</div>
					)}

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
								chat with personas or trigger studio interactions.
							</span>
						</div>
					) : (
						<div className="space-y-3">
							{/* Interactive Conversation Thread */}
							<div
								className="rounded-md border p-3 space-y-3 max-h-[340px] overflow-y-auto"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
								}}
								data-testid="crew-watercooler-chat-thread"
							>
								{activeThread.length === 0 ? (
									<div className="space-y-2.5 py-2">
										<p className="text-xs" style={{ color: theme.colors.textDim }}>
											Start a conversation with{' '}
											<strong style={{ color: theme.colors.textMain }}>
												{activePersona?.displayName}
											</strong>{' '}
											to learn how they think, what they catch in reviews, or bounce an idea off
											them:
										</p>
										<div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
											{CONVERSATION_STARTERS.map((starter, idx) => (
												<button
													key={starter.label}
													type="button"
													disabled={busyKind !== null}
													onClick={() => void handleSendChat(starter.prompt)}
													className="text-left px-2.5 py-2 rounded border text-xs transition-colors disabled:opacity-50"
													style={{
														backgroundColor: theme.colors.bgSidebar,
														borderColor: theme.colors.border,
														color: theme.colors.textMain,
													}}
													data-testid={`crew-watercooler-starter-${idx}`}
												>
													<div className="font-medium">{starter.label}</div>
													<div
														className="text-2xs truncate"
														style={{ color: theme.colors.textDim }}
													>
														{starter.prompt}
													</div>
												</button>
											))}
										</div>
									</div>
								) : (
									<div className="space-y-3">
										{activeThread.map((turn) => {
											const speaker = personaLookup.get(turn.personaId);
											const cap =
												turn.kind === 'watercooler' ? MAX_WATERCOOLER_CHAT_CHARS : MAX_BANTER_CHARS;
											const safeReply = sanitizeBoardDisplayText(turn.reply).slice(0, cap);
											const safePrompt = sanitizeBoardDisplayText(turn.promptLabel);
											return (
												<div key={turn.banterId} className="space-y-1.5">
													{safePrompt && (
														<div className="flex justify-end">
															<div
																className="max-w-[85%] rounded-lg px-2.5 py-1.5 text-xs border"
																style={{
																	backgroundColor: theme.colors.accentDim,
																	borderColor: theme.colors.accent,
																	color: theme.colors.textMain,
																}}
															>
																{safePrompt}
															</div>
														</div>
													)}
													<div className="flex items-start gap-2">
														{speaker && (
															<CrewAvatar
																profile={speaker}
																theme={theme}
																colorBlindMode={colorBlindMode}
																size={24}
															/>
														)}
														<div
															className="flex-1 min-w-0 rounded-lg border px-3 py-2 space-y-1"
															style={{
																backgroundColor: theme.colors.bgSidebar,
																borderColor: theme.colors.border,
															}}
														>
															<div className="flex flex-wrap items-center justify-between gap-2 text-2xs">
																<span
																	className="font-semibold"
																	style={{ color: theme.colors.textMain }}
																>
																	{speaker
																		? `${speaker.displayName} (${getPersonaSubtitle(speaker)})`
																		: turn.personaId}
																</span>
																<span style={{ color: theme.colors.textDim }}>
																	{turn.mode === 'ai_spiced' ? 'Live AI' : 'Studio Voice'} ·{' '}
																	{formatRelativeTime(turn.createdAtMs)}
																</span>
															</div>
															<p
																className="text-xs leading-relaxed whitespace-pre-wrap break-words"
																style={{ color: theme.colors.textMain }}
															>
																{safeReply}
															</p>
														</div>
													</div>
												</div>
											);
										})}
										<div ref={chatEndRef} />
									</div>
								)}
							</div>

							{/* Latest Action Card Display (for Desk Poke / PIP / Roast / Coffee Run feedback) */}
							{latestCard && latestCard.kind !== 'watercooler' && (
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

							{/* Pre-send AI Synthesis Disclosure for Interactive Chat */}
							<div
								className="flex flex-wrap items-center justify-between gap-2 rounded border px-2.5 py-1.5 text-2xs"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: localInferenceActive ? theme.colors.border : warningColor,
									color: theme.colors.textDim,
								}}
								data-testid="crew-watercooler-composer-disclosure"
							>
								<span className="inline-flex items-center gap-1.5">
									<Cpu
										className="w-3 h-3 shrink-0"
										style={{ color: localInferenceActive ? accentText : warningText }}
										aria-hidden="true"
									/>
									{localInferenceActive ? (
										<span>
											Interactive chat routes to Local AI ({storeSettings?.localInference?.model})
											over loopback, with $0 deterministic Studio Voice fallback if offline.
										</span>
									) : (
										<span>
											Interactive chat and starters send your message to an external{' '}
											<strong style={{ color: theme.colors.textMain }}>{cliProviderLabel}</strong>{' '}
											for AI synthesis when available (read-only), or fall back to $0 deterministic
											Studio Voice if unavailable.
										</span>
									)}
								</span>
							</div>

							{/* Interactive Chat Composer */}
							<form
								onSubmit={(e) => {
									e.preventDefault();
									void handleSendChat();
								}}
								className="flex items-center gap-2"
							>
								<input
									type="text"
									value={chatDraft}
									onChange={(e) => {
										setChatDraft(e.target.value);
										if (chatError) {
											setChatError(null);
											setFailedChatRetry(null);
										}
									}}
									disabled={busyKind !== null}
									placeholder={
										activePersona
											? `Chat with ${activePersona.displayName} - ask how they work, pitch an idea, or trade banter...`
											: 'Say something to the Crew...'
									}
									aria-label="Message Crew persona in Watercooler"
									className="flex-1 rounded border px-3 py-2 text-xs"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
									data-testid="crew-watercooler-chat-input"
								/>
								<button
									type="submit"
									disabled={busyKind !== null || !chatDraft.trim()}
									className="inline-flex items-center gap-1.5 px-3 py-2 rounded text-xs font-medium disabled:opacity-40 shrink-0"
									style={{
										backgroundColor: theme.colors.accent,
										color: theme.colors.accentForeground,
									}}
									data-testid="crew-watercooler-chat-send"
								>
									{busyKind === 'watercooler' ? (
										<Loader2 className="w-3.5 h-3.5 motion-safe:animate-spin" aria-hidden="true" />
									) : (
										<Send className="w-3.5 h-3.5" aria-hidden="true" />
									)}
									Send
								</button>
								{coHostPersona && activeThread.length > 0 && (
									<button
										type="button"
										disabled={busyKind !== null}
										onClick={() => {
											const lastTurn = activeThread[activeThread.length - 1];
											void handleSendChat(
												`React to what ${activePersona?.displayName ?? 'your teammate'} just said: "${lastTurn.reply.slice(0, 140)}"`,
												coHostPersona.id
											);
										}}
										className="inline-flex items-center gap-1 px-2.5 py-2 rounded border text-2xs font-medium shrink-0 disabled:opacity-40"
										style={{
											backgroundColor: theme.colors.bgActivity,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}}
										data-testid="crew-watercooler-cohost-chime-btn"
									>
										<Users className="w-3 h-3" aria-hidden="true" />
										{coHostPersona.displayName} chime in
									</button>
								)}
							</form>

							{chatError && (
								<div
									role="alert"
									className="flex flex-wrap items-center justify-between gap-2 rounded border px-2.5 py-1.5 text-2xs"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor: errorText,
										color: errorText,
									}}
									data-testid="crew-watercooler-chat-error"
								>
									<span>{chatError}</span>
									<button
										type="button"
										disabled={busyKind !== null}
										onClick={() =>
											void handleSendChat(
												failedChatRetry?.overrideMessage,
												failedChatRetry?.speakerOverrideId
											)
										}
										className="px-2 py-0.5 rounded border text-2xs font-medium disabled:opacity-40 shrink-0"
										style={{
											backgroundColor: theme.colors.bgActivity,
											borderColor: errorText,
											color: errorText,
										}}
										data-testid="crew-watercooler-chat-retry"
									>
										Retry
									</button>
								</div>
							)}

							{/* Compact Quick Studio Actions Row */}
							<div
								className="flex flex-wrap items-center gap-1.5 pt-1 border-t"
								style={{ borderColor: theme.colors.border }}
							>
								<span className="text-2xs font-medium mr-1" style={{ color: theme.colors.textDim }}>
									Quick banter:
								</span>
								<button
									type="button"
									onClick={() => void handleBanterAction('poke')}
									disabled={busyKind !== null}
									className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs font-medium disabled:opacity-50"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
									data-testid="crew-action-poke"
								>
									<MessageSquare
										className="w-3 h-3"
										style={{ color: theme.colors.accent }}
										aria-hidden="true"
									/>
									Desk Poke
								</button>

								<button
									type="button"
									onClick={() => void handleBanterAction('hype')}
									disabled={busyKind !== null}
									className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs font-medium disabled:opacity-50"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
									data-testid="crew-action-hype"
								>
									<Coffee className="w-3 h-3" style={{ color: successColor }} aria-hidden="true" />
									Coffee Run
								</button>

								<button
									type="button"
									onClick={() => void handleBanterAction('pip')}
									disabled={busyKind !== null}
									className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs font-medium disabled:opacity-50"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
									data-testid="crew-action-pip"
								>
									<FileWarning
										className="w-3 h-3"
										style={{ color: warningColor }}
										aria-hidden="true"
									/>
									Mock PIP
								</button>

								<div className="inline-flex items-center gap-1">
									<button
										type="button"
										onClick={() => void handleBanterAction('roast')}
										disabled={busyKind !== null}
										className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs font-medium disabled:opacity-50"
										style={{
											backgroundColor: theme.colors.bgActivity,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}}
										data-testid="crew-action-roast"
									>
										<Flame className="w-3 h-3" style={{ color: warningColor }} aria-hidden="true" />
										Roast
									</button>
									<select
										value={roastTargetId}
										onChange={(e) => setRoastTargetId(e.target.value)}
										aria-label="Roast target"
										className="px-1.5 py-1 rounded border text-2xs"
										style={{
											backgroundColor: theme.colors.bgMain,
											borderColor: theme.colors.border,
											color: theme.colors.textDim,
										}}
									>
										<option value="diff">Active Diff</option>
										{effectiveRoster
											.filter((p) => p.id !== activePersona?.id)
											.map((p) => (
												<option key={p.id} value={p.id}>
													{p.displayName}
												</option>
											))}
									</select>
								</div>
							</div>
						</div>
					)}
				</section>

				{/* Right Column: Manager Stamps + Recent Crew Lounge Activity */}
				<div className="lg:col-span-4 space-y-3">
					<section
						aria-label="Manager Stamp and Kudos (Non-VV)"
						className="rounded-lg border p-3.5 space-y-3"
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

						<div className="space-y-1">
							<label
								htmlFor="crew-kudos-task-select"
								className="block text-2xs font-medium"
								style={{ color: theme.colors.textDim }}
							>
								Task / Work Awarded For (Crew self-learning signal)
							</label>
							<select
								id="crew-kudos-task-select"
								value={kudosTaskId}
								onChange={(e) => setKudosTaskId(e.target.value)}
								aria-label="Task or work this award is for"
								className="w-full rounded border px-2 py-1.5 text-xs"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
								data-testid="crew-kudos-task-select"
							>
								<option value="">General feedback (no specific task)</option>
								{awardTaskOptions.map((t) => {
									const participated =
										activePersona &&
										t.engagedPersonaIds.some(
											(id) => id.toLowerCase() === activePersona.id.toLowerCase()
										);
									return (
										<option key={t.taskId} value={t.taskId}>
											{`${participated ? '' : '[Other] '}${sanitizeBoardDisplayText(t.title)} (${sanitizeBoardDisplayText(t.workspaceLabel)})`}
										</option>
									);
								})}
							</select>
							<p className="text-2xs" style={{ color: theme.colors.textDim }}>
								Reinforces persona memory and reward learning (never alters Verified Value).
							</p>
						</div>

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
								disabled={!kudosNote.trim() || kudosSubmitting}
								className="inline-flex items-center gap-1 px-3 py-1.5 rounded text-xs font-medium disabled:opacity-40"
								style={{
									backgroundColor: theme.colors.accent,
									color: theme.colors.accentForeground,
								}}
								data-testid="crew-kudos-submit-btn"
							>
								<Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
								{kudosSubmitting ? 'Saving...' : 'Award Stamp'}
							</button>
						</div>

						{kudosErrorMessage && (
							<div
								className="text-2xs"
								style={{ color: errorText }}
								role="alert"
								data-testid="crew-kudos-error"
							>
								{kudosErrorMessage}
							</div>
						)}

						{kudosSavedMessage && (
							<div
								className="text-2xs"
								style={{ color: successText }}
								role="status"
								data-testid="crew-kudos-saved"
							>
								{kudosSavedMessage}
							</div>
						)}
					</section>

					{/* Recent Crew Lounge Feed across all personas */}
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
								Recent Lounge ({Math.min(15, combinedHistory.length)})
							</h3>
							<span className="text-2xs" style={{ color: theme.colors.textDim }}>
								Click to chat
							</span>
						</div>

						{combinedHistory.length === 0 ? (
							<p className="text-xs py-1" style={{ color: theme.colors.textDim }}>
								No lounge chats yet. Pick a persona and ask a question or click a starter above.
							</p>
						) : (
							<>
								<ul className="space-y-1.5 max-h-[260px] overflow-y-auto">
									{(showAllLoungeHistory ? combinedHistory : combinedHistory.slice(0, 15)).map(
										(item) => {
											const speaker = personaLookup.get(item.personaId);
											const cap =
												item.kind === 'watercooler' ? MAX_WATERCOOLER_CHAT_CHARS : MAX_BANTER_CHARS;
											const safeReply = sanitizeBoardDisplayText(item.reply).slice(0, cap);
											return (
												<li key={item.banterId}>
													<button
														type="button"
														onClick={() => setSelectedPersonaId(item.personaId)}
														className="w-full text-left rounded border px-2.5 py-2 text-xs space-y-1 transition-colors"
														style={{
															backgroundColor: theme.colors.bgMain,
															borderColor:
																item.personaId === activePersona?.id
																	? theme.colors.accent
																	: theme.colors.border,
														}}
													>
														<div className="flex flex-wrap items-center justify-between gap-1 text-2xs">
															<span
																className="font-semibold"
																style={{ color: theme.colors.textMain }}
															>
																{speaker?.displayName ?? item.personaId}
															</span>
															<span
																className="tabular-nums"
																style={{ color: theme.colors.textDim }}
															>
																{formatRelativeTime(item.createdAtMs)}
															</span>
														</div>
														<p className="line-clamp-2" style={{ color: theme.colors.textDim }}>
															{safeReply}
														</p>
													</button>
												</li>
											);
										}
									)}
								</ul>
								{combinedHistory.length > 15 && (
									<button
										type="button"
										onClick={() => setShowAllLoungeHistory((prev) => !prev)}
										className="text-2xs font-medium hover:underline cursor-pointer"
										style={{ color: accentText }}
										data-testid="crew-watercooler-history-show-more"
									>
										{showAllLoungeHistory
											? 'Show recent 15'
											: `Show all ${combinedHistory.length} lounge messages (+${combinedHistory.length - 15} more)`}
									</button>
								)}
							</>
						)}
					</section>
				</div>
			</div>
		</div>
	);
}
