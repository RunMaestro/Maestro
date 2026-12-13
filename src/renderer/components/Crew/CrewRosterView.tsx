/**
 * CrewRosterView - Surface 2 ("Team Roster & Browseable Agent Dossiers").
 *
 * Displays all 13+ Universal Personas + discovered DomainCraft/session drop-ins with:
 * - `<FilterInput>` searching persona name, alter-ego, role, gates, squad
 * - Squad `<SegmentedControl>` (`All | Governance | Core Build | Ops | Growth`)
 * - Cards vs Table view toggle (`<SortableTh>` + `useTableSort`)
 * - Toolbar `<Pager>` (`usePagination`, pageSize = 32, hidden when single page)
 * - Hired/engaged vs standby icon+text status pills, 1-click Hire/Bench actions,
 *   and inline Dossier drill-down (`CrewDossierView`).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
	Eye,
	Grid3X3,
	LayoutGrid,
	ScatterChart,
	Table2,
	UserMinus,
	UserPlus,
	Users,
} from 'lucide-react';
import type { Theme } from '../../types';
import type {
	CrewAnalyticsHorizon,
	CrewChemistryReport,
	CrewPersonaProfile,
	CrewQuadrantReport,
	CrewWorkspaceScope,
} from '../../../shared/crew/types';
import { CREW_BUILTIN_PERSONA_CATALOG } from '../../../shared/crew/constants';
import { FilterInput } from '../ui/FilterInput';
import { SegmentedControl } from '../ui/SegmentedControl';
import { SortableTh } from '../ui/SortableTh';
import { Pager } from '../ui/Pager';
import { SkeletonBox } from '../ui/SkeletonBox';
import { Sparkline } from '../widgets';
import { useTableSort } from '../../hooks/ui/useTableSort';
import { usePagination } from '../../hooks/ui/usePagination';
import { useCrewStore } from '../../stores/crewStore';
import { notifyToast } from '../../stores/notificationStore';
import { safeClipboardWrite } from '../../utils/clipboard';
import { useCrewWorkspaceHash } from '../../utils/crewWorkspaceHash';
import { CrewDossierView } from './CrewDossierView';
import { CrewEfficiencyQuadrant } from './CrewEfficiencyQuadrant';
import { CrewChemistryMatrix } from './CrewChemistryMatrix';
import {
	CrewAvatar,
	CrewPersonaGlyph,
	CrewStatusIcon,
	getCrewEngagementVisual,
	getCrewPersonaTokens,
	getCrewSemanticTextColor,
	getCrewSquadColor,
	getPersonaSubtitle,
} from './crewTheme';

export interface CrewRosterViewProps {
	theme: Theme;
	colorBlindMode: boolean;
	/** Optional initial sub-tab (`'roster' | 'quadrant' | 'chemistry'`). */
	initialSubTab?: RosterSubTab;
	/** Optional preloaded Quadrant report (useful for tests/SSR). */
	initialQuadrantReport?: CrewQuadrantReport | null;
	/** Optional preloaded Chemistry report (useful for tests/SSR). */
	initialChemistryReport?: CrewChemistryReport | null;
	/** Floor #7: block local roster mutations while inspecting a read-only hosted peer mirror. */
	readOnly?: boolean;
	readOnlyReason?: string;
}

type RosterSubTab = 'roster' | 'quadrant' | 'chemistry';
type RosterSortKey = 'name' | 'squad' | 'status' | 'vvu' | 'rigor';

function formatVvuNumber(vvu: number): string {
	if (!Number.isFinite(vvu) || vvu <= 0) return '0';
	return Number.isInteger(vvu) ? String(vvu) : vvu.toFixed(1);
}
type RosterViewMode = 'cards' | 'table';
type SquadFilter = 'all' | 'governance' | 'build' | 'ops' | 'growth';

const ROSTER_PAGE_SIZE = 32;

function buildFallbackCatalogProfiles(): CrewPersonaProfile[] {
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
}

export function CrewRosterView({
	theme,
	colorBlindMode,
	initialSubTab = 'roster',
	initialQuadrantReport = null,
	initialChemistryReport = null,
	readOnly = false,
	readOnlyReason,
}: CrewRosterViewProps) {
	const roster = useCrewStore((s) => s.roster);
	const loading = useCrewStore((s) => s.loading);
	const selectedPeerId = useCrewStore((s) => s.selectedPeerId);
	const federationPeers = useCrewStore((s) => s.federationPeers);
	const federationSnapshot = useCrewStore((s) => s.federationSnapshot);
	const federationLoading = useCrewStore((s) => s.federationLoading);
	const selectFederationPeer = useCrewStore((s) => s.selectFederationPeer);
	const isViewingHostedPeer = Boolean(selectedPeerId);
	const selectedHostedPeer = useMemo(
		() => federationPeers.find((p) => p.peerId === selectedPeerId) ?? null,
		[federationPeers, selectedPeerId]
	);
	const effectiveReadOnly = readOnly || isViewingHostedPeer;
	const effectiveReadOnlyReason =
		readOnlyReason ??
		(selectedHostedPeer
			? `Hosted on ${selectedHostedPeer.hostLabel} (read-only mirror). Manage roster directly on that host.`
			: 'Hosted read-only mirror. Manage roster directly on that host.');
	const selectedPersonaId = useCrewStore((s) => s.selectedPersonaId);
	const setSelectedPersonaId = useCrewStore((s) => s.setSelectedPersonaId);
	const setActiveTab = useCrewStore((s) => s.setActiveTab);
	const storeWorkspaceHash = useCrewStore((s) => s.workspaceHash);
	const storeWorkspaceScope = useCrewStore((s) => s.workspaceScope);
	const dossier = useCrewStore((s) => s.dossier);
	const dossierLoading = useCrewStore((s) => s.dossierLoading);
	const dossierError = useCrewStore((s) => s.dossierError);
	const dossierHorizon = useCrewStore((s) => s.dossierHorizon);
	const setDossierHorizon = useCrewStore((s) => s.setDossierHorizon);
	const dossierWindowMode = useCrewStore((s) => s.dossierWindowMode);
	const setDossierWindowMode = useCrewStore((s) => s.setDossierWindowMode);
	const settings = useCrewStore((s) => s.settings);
	const sanitizedShareMode = useCrewStore((s) => s.sanitizedShareMode);
	const rosterFilterQuery = useCrewStore((s) => s.rosterFilterQuery);
	const setRosterFilterQuery = useCrewStore((s) => s.setRosterFilterQuery);
	const rosterSquadFilter = useCrewStore((s) => s.rosterSquadFilter);
	const setRosterSquadFilter = useCrewStore((s) => s.setRosterSquadFilter);
	const applyRosterAction = useCrewStore((s) => s.applyRosterAction);
	const triggerBanter = useCrewStore((s) => s.triggerBanter);
	const refreshHighlight = useCrewStore((s) => s.refreshHighlight);
	const exportDossier = useCrewStore((s) => s.exportDossier);
	const loadDossier = useCrewStore((s) => s.loadDossier);

	const [subTab, setSubTab] = useState<RosterSubTab>(initialSubTab);
	const [viewMode, setViewMode] = useState<RosterViewMode>('cards');
	const [analyticsHorizon, setAnalyticsHorizon] = useState<CrewAnalyticsHorizon>('1m');
	const [analyticsScope, setAnalyticsScope] = useState<CrewWorkspaceScope>(storeWorkspaceScope);
	const {
		hash: resolvedWorkspaceHash,
		pending: workspaceHashPending,
		normalizedPath: activeWorkspacePath,
	} = useCrewWorkspaceHash({ enabled: !isViewingHostedPeer });
	const activeWorkspacePathRef = useRef(activeWorkspacePath);
	activeWorkspacePathRef.current = activeWorkspacePath;
	const resolvedWorkspaceHashRef = useRef(resolvedWorkspaceHash);
	resolvedWorkspaceHashRef.current = resolvedWorkspaceHash;
	const workspaceHashPendingRef = useRef(workspaceHashPending);
	workspaceHashPendingRef.current = workspaceHashPending;

	const effectiveCurrentWorkspaceHash = activeWorkspacePath
		? resolvedWorkspaceHash
		: storeWorkspaceHash;
	const waitingForCurrentWorkspaceHash =
		analyticsScope === 'current' &&
		Boolean(activeWorkspacePath) &&
		(workspaceHashPending || !resolvedWorkspaceHash);
	// In Current Workspace scope, hide stale dossiers and block exports until the active
	// workspace's hash resolves and matches the store's workspaceHash (I10). Keep All Workspaces independent.
	const dossierWorkspaceUnready =
		storeWorkspaceScope === 'current' &&
		Boolean(activeWorkspacePath) &&
		(workspaceHashPending ||
			!resolvedWorkspaceHash ||
			storeWorkspaceHash !== resolvedWorkspaceHash);
	const analyticsRequestKey =
		analyticsScope === 'all'
			? `all::all::${analyticsHorizon}::${sanitizedShareMode ? '1' : '0'}`
			: `current::${activeWorkspacePath}::${effectiveCurrentWorkspaceHash ?? ''}::${analyticsHorizon}::${sanitizedShareMode ? '1' : '0'}`;
	const [quadrantReportState, setQuadrantReportState] = useState<{
		key: string;
		report: CrewQuadrantReport;
	} | null>(null);
	const [quadrantErrorState, setQuadrantErrorState] = useState<{
		key: string;
		message: string;
	} | null>(null);
	const [quadrantLoading, setQuadrantLoading] = useState(false);
	const [chemistryReportState, setChemistryReportState] = useState<{
		key: string;
		report: CrewChemistryReport;
	} | null>(null);
	const [chemistryErrorState, setChemistryErrorState] = useState<{
		key: string;
		message: string;
	} | null>(null);
	const [chemistryLoading, setChemistryLoading] = useState(false);

	const quadrantReport =
		initialQuadrantReport ??
		(quadrantReportState?.key === analyticsRequestKey ? quadrantReportState.report : null);
	const quadrantError =
		quadrantErrorState?.key === analyticsRequestKey ? quadrantErrorState.message : null;
	const chemistryReport =
		initialChemistryReport ??
		(chemistryReportState?.key === analyticsRequestKey ? chemistryReportState.report : null);
	const chemistryError =
		chemistryErrorState?.key === analyticsRequestKey ? chemistryErrorState.message : null;

	const mountedRef = useRef(true);
	const quadrantReqSeqRef = useRef(0);
	const chemistryReqSeqRef = useRef(0);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			quadrantReqSeqRef.current += 1;
			chemistryReqSeqRef.current += 1;
		};
	}, []);

	useEffect(() => {
		setAnalyticsScope(storeWorkspaceScope);
	}, [storeWorkspaceScope]);

	const fetchQuadrant = useCallback(async () => {
		if (isViewingHostedPeer) return;
		if (waitingForCurrentWorkspaceHash) return;
		const bridge = typeof window !== 'undefined' ? window.maestro?.crew : null;
		if (!bridge?.getEfficiencyQuadrant) return;
		const reqSeq = ++quadrantReqSeqRef.current;
		const reqKey = analyticsRequestKey;
		setQuadrantLoading(true);
		setQuadrantErrorState(null);
		try {
			const res = await bridge.getEfficiencyQuadrant({
				workspaceHash: analyticsScope === 'all' ? undefined : effectiveCurrentWorkspaceHash,
				workspaceScope: analyticsScope,
				allWorkspaces: analyticsScope === 'all',
				horizon: analyticsHorizon,
				sanitized: sanitizedShareMode,
			});
			if (!mountedRef.current || reqSeq !== quadrantReqSeqRef.current) return;
			setQuadrantReportState({ key: reqKey, report: res });
		} catch (err) {
			if (!mountedRef.current || reqSeq !== quadrantReqSeqRef.current) return;
			setQuadrantErrorState({
				key: reqKey,
				message: err instanceof Error ? err.message : 'Could not load Quadrant analytics.',
			});
		} finally {
			if (mountedRef.current && reqSeq === quadrantReqSeqRef.current) {
				setQuadrantLoading(false);
			}
		}
	}, [
		isViewingHostedPeer,
		waitingForCurrentWorkspaceHash,
		analyticsHorizon,
		analyticsRequestKey,
		analyticsScope,
		sanitizedShareMode,
		effectiveCurrentWorkspaceHash,
	]);

	const fetchChemistry = useCallback(async () => {
		if (isViewingHostedPeer) return;
		if (waitingForCurrentWorkspaceHash) return;
		const bridge = typeof window !== 'undefined' ? window.maestro?.crew : null;
		if (!bridge?.getChemistryMatrix) return;
		const reqSeq = ++chemistryReqSeqRef.current;
		const reqKey = analyticsRequestKey;
		setChemistryLoading(true);
		setChemistryErrorState(null);
		try {
			const res = await bridge.getChemistryMatrix({
				workspaceHash: analyticsScope === 'all' ? undefined : effectiveCurrentWorkspaceHash,
				workspaceScope: analyticsScope,
				allWorkspaces: analyticsScope === 'all',
				horizon: analyticsHorizon,
				sanitized: sanitizedShareMode,
			});
			if (!mountedRef.current || reqSeq !== chemistryReqSeqRef.current) return;
			setChemistryReportState({ key: reqKey, report: res });
		} catch (err) {
			if (!mountedRef.current || reqSeq !== chemistryReqSeqRef.current) return;
			setChemistryErrorState({
				key: reqKey,
				message: err instanceof Error ? err.message : 'Could not load Chemistry analytics.',
			});
		} finally {
			if (mountedRef.current && reqSeq === chemistryReqSeqRef.current) {
				setChemistryLoading(false);
			}
		}
	}, [
		isViewingHostedPeer,
		waitingForCurrentWorkspaceHash,
		analyticsHorizon,
		analyticsRequestKey,
		analyticsScope,
		sanitizedShareMode,
		effectiveCurrentWorkspaceHash,
	]);

	useEffect(() => {
		if (isViewingHostedPeer) {
			quadrantReqSeqRef.current += 1;
			setQuadrantLoading(false);
			return undefined;
		}
		if (subTab === 'quadrant' && !initialQuadrantReport) {
			if (waitingForCurrentWorkspaceHash) {
				quadrantReqSeqRef.current += 1;
				setQuadrantLoading(true);
				return () => {
					quadrantReqSeqRef.current += 1;
				};
			}
			void fetchQuadrant();
			return () => {
				quadrantReqSeqRef.current += 1;
				setQuadrantLoading(false);
			};
		}
		return undefined;
	}, [
		isViewingHostedPeer,
		subTab,
		fetchQuadrant,
		initialQuadrantReport,
		waitingForCurrentWorkspaceHash,
	]);

	useEffect(() => {
		if (isViewingHostedPeer) {
			chemistryReqSeqRef.current += 1;
			setChemistryLoading(false);
			return undefined;
		}
		if (subTab === 'chemistry' && !initialChemistryReport) {
			if (waitingForCurrentWorkspaceHash) {
				chemistryReqSeqRef.current += 1;
				setChemistryLoading(true);
				return () => {
					chemistryReqSeqRef.current += 1;
				};
			}
			void fetchChemistry();
			return () => {
				chemistryReqSeqRef.current += 1;
				setChemistryLoading(false);
			};
		}
		return undefined;
	}, [
		isViewingHostedPeer,
		subTab,
		fetchChemistry,
		initialChemistryReport,
		waitingForCurrentWorkspaceHash,
	]);

	const handleSendPairToWatercooler = useCallback(
		(writerId: string, verifierId: string) => {
			if (effectiveReadOnly) return;
			void triggerBanter('roast', writerId, verifierId);
			setActiveTab('watercooler');
		},
		[effectiveReadOnly, triggerBanter, setActiveTab]
	);

	const { sortKey, direction, isDescending, toggleSort } = useTableSort<RosterSortKey>('status', {
		defaultDirectionFor: (key) => (key === 'name' || key === 'squad' ? 'asc' : 'desc'),
	});

	const peerRoster = useMemo(() => {
		if (!isViewingHostedPeer) return [];
		return federationSnapshot?.peerId === selectedPeerId ? federationSnapshot.roster : [];
	}, [isViewingHostedPeer, federationSnapshot, selectedPeerId]);

	const effectiveRoster = useMemo(() => {
		if (isViewingHostedPeer) return peerRoster;
		return roster.length > 0 ? roster : buildFallbackCatalogProfiles();
	}, [isViewingHostedPeer, peerRoster, roster]);

	const effectiveLoading = isViewingHostedPeer ? federationLoading : loading;

	const filteredSorted = useMemo(() => {
		const q = rosterFilterQuery.trim().toLowerCase();
		const filtered = effectiveRoster.filter((p) => {
			if (rosterSquadFilter !== 'all' && p.squad.toLowerCase() !== rosterSquadFilter) {
				return false;
			}
			if (!q) return true;
			const haystack = [
				p.id,
				p.displayName,
				p.handle,
				p.squad,
				p.roleSummary,
				p.nickname ?? '',
				...p.gates,
				...p.alterEgos.map((a) => a.name),
			]
				.join(' ')
				.toLowerCase();
			return haystack.includes(q);
		});

		const statusRank = (p: CrewPersonaProfile): number => {
			if (p.engagementStatus === 'engaged') return 5;
			if (p.engagementStatus === 'verifying') return 4;
			if (p.engagementStatus === 'blocked') return 3;
			if (p.hired) return 2;
			if (p.installed) return 1;
			return 0;
		};

		return [...filtered].sort((a, b) => {
			let diff = 0;
			if (sortKey === 'name') {
				diff = a.displayName.localeCompare(b.displayName);
			} else if (sortKey === 'squad') {
				diff = a.squad.localeCompare(b.squad);
			} else if (sortKey === 'vvu') {
				diff = (a.vvuStats?.totalVvu ?? 0) - (b.vvuStats?.totalVvu ?? 0);
			} else if (sortKey === 'rigor') {
				diff = a.rigorLevel.localeCompare(b.rigorLevel);
			} else {
				diff = statusRank(a) - statusRank(b);
				if (diff === 0) diff = b.displayName.localeCompare(a.displayName);
			}
			return isDescending ? -diff : diff;
		});
	}, [effectiveRoster, rosterFilterQuery, rosterSquadFilter, sortKey, isDescending]);

	const pager = usePagination(
		filteredSorted,
		ROSTER_PAGE_SIZE,
		`${rosterFilterQuery}:${rosterSquadFilter}:${sortKey}:${direction}`
	);

	const exportSeqRef = useRef(0);

	useEffect(() => {
		exportSeqRef.current += 1;
	}, [
		selectedPersonaId,
		isViewingHostedPeer,
		storeWorkspaceScope,
		storeWorkspaceHash,
		activeWorkspacePath,
		resolvedWorkspaceHash,
		sanitizedShareMode,
		dossierHorizon,
		dossierWindowMode,
	]);

	const handleExportDossier = useCallback(
		async (personaId: string, format: 'md' | 'json') => {
			const reqSeq = ++exportSeqRef.current;
			const startState = useCrewStore.getState();
			const reqScope = startState.workspaceScope;
			const reqHash = startState.workspaceHash;
			const reqPath = activeWorkspacePathRef.current;
			const reqResolvedHash = resolvedWorkspaceHashRef.current;
			const reqSanitized = startState.sanitizedShareMode;
			const reqHorizon = startState.dossierHorizon;
			const reqWindowMode = startState.dossierWindowMode;

			// Gate Current Workspace exports until the active workspace path's hash has resolved (I10).
			if (
				reqScope === 'current' &&
				reqPath &&
				(workspaceHashPendingRef.current || !reqResolvedHash || reqHash !== reqResolvedHash)
			) {
				return null;
			}

			const isExportStillCurrent = (): boolean => {
				if (!mountedRef.current || exportSeqRef.current !== reqSeq) return false;
				const curr = useCrewStore.getState();
				if (curr.selectedPeerId !== null) return false;
				if (curr.selectedPersonaId !== personaId) return false;
				if (
					curr.workspaceScope !== reqScope ||
					curr.workspaceHash !== reqHash ||
					curr.sanitizedShareMode !== reqSanitized ||
					curr.dossierHorizon !== reqHorizon ||
					curr.dossierWindowMode !== reqWindowMode
				) {
					return false;
				}
				if (reqScope === 'current') {
					if (activeWorkspacePathRef.current !== reqPath) return false;
					if (
						reqPath &&
						(workspaceHashPendingRef.current ||
							resolvedWorkspaceHashRef.current !== reqResolvedHash ||
							curr.workspaceHash !== resolvedWorkspaceHashRef.current)
					) {
						return false;
					}
				}
				return true;
			};
			if (!isExportStillCurrent()) return null;

			const res = await exportDossier(personaId, format, false);
			if (!isExportStillCurrent()) return null;
			if (!res) {
				notifyToast({
					type: 'error',
					title: 'Dossier Export Failed',
					message:
						useCrewStore.getState().dossierError ??
						'Could not export persona dossier. Please try again.',
				});
				return null;
			}
			const copied = await safeClipboardWrite(res.content);
			if (!isExportStillCurrent()) return res;
			if (copied) {
				notifyToast({
					type: 'success',
					title: 'Dossier Exported',
					message: `Copied audited dossier${res.sanitized ? ' (sanitized share card)' : ''} to clipboard.`,
				});
			} else {
				notifyToast({
					type: 'warning',
					title: 'Dossier Exported',
					message: `Generated ${res.format.toUpperCase()} dossier (${res.content.length} chars), but clipboard write was unavailable.`,
				});
			}
			return res;
		},
		[exportDossier]
	);

	// Inline Dossier View when a persona is selected (Local host only; never open local dossier for a hosted peer)
	if (selectedPersonaId && !isViewingHostedPeer) {
		return (
			<CrewDossierView
				theme={theme}
				colorBlindMode={colorBlindMode}
				dossier={
					!dossierWorkspaceUnready &&
					dossier?.profile.id === selectedPersonaId &&
					dossier.sanitized === sanitizedShareMode
						? dossier
						: null
				}
				roster={effectiveRoster}
				autonomyLevel={settings?.autonomyLevel ?? 'critical_only'}
				banterEnabled={
					effectiveReadOnly ? false : (settings?.defaultBanterLevel ?? 'playful') !== 'off'
				}
				aiPolishEnabled={settings?.spotlightAiPolishEnabled ?? false}
				sanitizedShareMode={sanitizedShareMode}
				horizon={dossierHorizon}
				onHorizonChange={setDossierHorizon}
				windowMode={dossierWindowMode}
				onWindowModeChange={setDossierWindowMode}
				loading={
					dossierLoading ||
					(storeWorkspaceScope === 'current' &&
						Boolean(activeWorkspacePath) &&
						workspaceHashPending)
				}
				error={dossierError}
				onRetry={() => void loadDossier(selectedPersonaId)}
				onBack={() => setSelectedPersonaId(null)}
				onRosterAction={effectiveReadOnly ? undefined : applyRosterAction}
				onTriggerBanter={effectiveReadOnly ? undefined : (kind, pid) => triggerBanter(kind, pid)}
				onRefreshHighlight={
					effectiveReadOnly ? undefined : (pid, h, ai) => refreshHighlight(pid, h, ai)
				}
				onExportDossier={handleExportDossier}
				onSelectTeammate={(pid) => setSelectedPersonaId(pid)}
			/>
		);
	}

	const hostedHostLabel = selectedHostedPeer?.hostLabel ?? selectedPeerId ?? 'hosted peer';

	return (
		<div className="flex flex-col gap-3 p-4 overflow-y-auto h-full" data-testid="crew-roster-view">
			{isViewingHostedPeer && (
				<div
					className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
						color: theme.colors.textDim,
					}}
					data-testid="crew-roster-hosted-banner"
				>
					<span className="inline-flex items-center gap-1.5">
						<Eye className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
						<span>
							Viewing read-only roster mirror from{' '}
							<strong style={{ color: theme.colors.textMain }}>{hostedHostLabel}</strong>. Local
							dossiers, analytics, and roster edits are disabled.
						</span>
					</span>
					<button
						type="button"
						onClick={() => void selectFederationPeer(null)}
						className="px-2.5 py-1 rounded border text-2xs font-semibold shrink-0"
						style={{
							backgroundColor: theme.colors.bgActivity,
							borderColor: theme.colors.accent,
							color: getCrewSemanticTextColor('accent', theme, colorBlindMode),
						}}
						data-testid="crew-roster-switch-local-btn"
					>
						Switch to Local Host
					</button>
				</div>
			)}

			{/* Sub-View Switcher: Roster | Quadrant | Chemistry (keeps Live Stage clean) */}
			<div className="flex flex-wrap items-center justify-between gap-2">
				<SegmentedControl<RosterSubTab>
					value={subTab}
					onChange={setSubTab}
					theme={theme}
					ariaLabel="Roster sub-view"
					testId="crew-roster-subtab"
					options={[
						{
							value: 'roster',
							label: 'Roster',
							shortLabel: 'List',
							icon: <Users className="w-3.5 h-3.5" aria-hidden="true" />,
						},
						{
							value: 'quadrant',
							label: 'Quadrant',
							shortLabel: 'Quad',
							icon: <ScatterChart className="w-3.5 h-3.5" aria-hidden="true" />,
						},
						{
							value: 'chemistry',
							label: 'Chemistry',
							shortLabel: 'Matrix',
							icon: <Grid3X3 className="w-3.5 h-3.5" aria-hidden="true" />,
						},
					]}
				/>
			</div>

			{isViewingHostedPeer && (subTab === 'quadrant' || subTab === 'chemistry') ? (
				<div
					className="rounded-lg border p-6 text-center flex flex-col items-center gap-2.5"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
					}}
					data-testid="crew-roster-hosted-analytics-unavailable"
				>
					<Eye className="w-5 h-5" style={{ color: theme.colors.textDim }} aria-hidden="true" />
					<h3 className="text-sm font-semibold" style={{ color: theme.colors.textMain }}>
						{subTab === 'quadrant' ? 'Efficiency Quadrant' : 'Chemistry Matrix'} is local-only
					</h3>
					<p className="text-xs max-w-md" style={{ color: theme.colors.textDim }}>
						Read-only Federation mirror snapshots from {hostedHostLabel} do not include{' '}
						{subTab === 'quadrant' ? 'Efficiency Quadrant' : 'Writer x Verifier Chemistry'}{' '}
						analytics. Switch back to Local Host to inspect your local workspace analytics.
					</p>
					<button
						type="button"
						onClick={() => void selectFederationPeer(null)}
						className="px-3 py-1.5 rounded border text-xs font-semibold"
						style={{
							backgroundColor: theme.colors.accentDim,
							borderColor: theme.colors.accent,
							color: getCrewSemanticTextColor('accent', theme, colorBlindMode),
						}}
						data-testid="crew-roster-analytics-switch-local-btn"
					>
						Switch to Local Host
					</button>
				</div>
			) : subTab === 'quadrant' ? (
				<div className="space-y-2">
					{quadrantError && !quadrantLoading && (
						<div
							role="alert"
							data-testid="crew-quadrant-error"
							className="flex items-center justify-between gap-2 px-3 py-2 rounded border text-xs"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: theme.colors.error,
								color: getCrewSemanticTextColor('error', theme, colorBlindMode),
							}}
						>
							<span>{quadrantError}</span>
							<button
								type="button"
								onClick={() => void fetchQuadrant()}
								className="px-2 py-0.5 rounded border text-2xs font-medium"
								style={{
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
								data-testid="crew-quadrant-retry-btn"
							>
								Retry
							</button>
						</div>
					)}
					<CrewEfficiencyQuadrant
						theme={theme}
						colorBlindMode={colorBlindMode}
						report={quadrantReport}
						loading={quadrantLoading}
						horizon={analyticsHorizon}
						onHorizonChange={setAnalyticsHorizon}
						workspaceScope={analyticsScope}
						onWorkspaceScopeChange={setAnalyticsScope}
						onSelectPersona={(pid) => setSelectedPersonaId(pid)}
						onRetry={() => void fetchQuadrant()}
					/>
				</div>
			) : subTab === 'chemistry' ? (
				<div className="space-y-2">
					{chemistryError && !chemistryLoading && (
						<div
							role="alert"
							data-testid="crew-chemistry-error"
							className="flex items-center justify-between gap-2 px-3 py-2 rounded border text-xs"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: theme.colors.error,
								color: getCrewSemanticTextColor('error', theme, colorBlindMode),
							}}
						>
							<span>{chemistryError}</span>
							<button
								type="button"
								onClick={() => void fetchChemistry()}
								className="px-2 py-0.5 rounded border text-2xs font-medium"
								style={{
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
								data-testid="crew-chemistry-retry-btn"
							>
								Retry
							</button>
						</div>
					)}
					<CrewChemistryMatrix
						theme={theme}
						colorBlindMode={colorBlindMode}
						report={chemistryReport}
						loading={chemistryLoading}
						horizon={analyticsHorizon}
						onHorizonChange={setAnalyticsHorizon}
						workspaceScope={analyticsScope}
						onWorkspaceScopeChange={setAnalyticsScope}
						banterEnabled={
							effectiveReadOnly ? false : (settings?.defaultBanterLevel ?? 'playful') !== 'off'
						}
						onSendToWatercooler={effectiveReadOnly ? undefined : handleSendPairToWatercooler}
						onSelectPersona={isViewingHostedPeer ? undefined : (pid) => setSelectedPersonaId(pid)}
					/>
				</div>
			) : (
				<>
					{/* Unified Single-Row Toolbar */}
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="flex flex-wrap items-center gap-2">
							<FilterInput
								theme={theme}
								value={rosterFilterQuery}
								onChange={setRosterFilterQuery}
								placeholder="Filter personas, gates, squad..."
								ariaLabel="Filter Crew roster"
								width={220}
								resultLabel={`${filteredSorted.length} of ${effectiveRoster.length}`}
							/>

							<SegmentedControl<SquadFilter>
								value={(rosterSquadFilter as SquadFilter) || 'all'}
								onChange={(sq) => setRosterSquadFilter(sq)}
								theme={theme}
								ariaLabel="Filter by squad"
								testId="crew-roster-squad-filter"
								options={[
									{ value: 'all', label: 'All' },
									{ value: 'governance', label: 'Governance', shortLabel: 'Gov' },
									{ value: 'build', label: 'Core Build', shortLabel: 'Build' },
									{ value: 'ops', label: 'Ops' },
									{ value: 'growth', label: 'Growth' },
								]}
							/>
						</div>

						<div className="flex items-center gap-2">
							{pager.isPaginated && (
								<Pager
									theme={theme}
									page={pager.page}
									totalPages={pager.totalPages}
									onPrev={pager.prevPage}
									onNext={pager.nextPage}
									canGoPrev={pager.canGoPrev}
									canGoNext={pager.canGoNext}
									ariaLabel="Crew roster pages"
									testId="crew-roster-pager"
								/>
							)}

							<SegmentedControl<RosterViewMode>
								value={viewMode}
								onChange={setViewMode}
								theme={theme}
								ariaLabel="Roster layout"
								testId="crew-roster-view-mode"
								iconOnly
								options={[
									{
										value: 'cards',
										label: 'Card Grid',
										icon: <LayoutGrid className="w-3.5 h-3.5" aria-hidden="true" />,
									},
									{
										value: 'table',
										label: 'Comparison Table',
										icon: <Table2 className="w-3.5 h-3.5" aria-hidden="true" />,
									},
								]}
							/>
						</div>
					</div>

					{!isViewingHostedPeer && roster.length === 0 && !loading && (
						<div
							className="rounded border px-3 py-2 text-xs"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: theme.colors.border,
								color: theme.colors.textDim,
							}}
							data-testid="crew-roster-empty-notice"
						>
							Showing built-in Universal Persona catalog. Verified Value (VV) and contribution
							spotlights populate automatically after your first verified Crew run.
						</div>
					)}

					{isViewingHostedPeer && !effectiveLoading && effectiveRoster.length === 0 && (
						<div
							className="rounded border px-3 py-4 text-xs text-center space-y-2"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: theme.colors.border,
								color: theme.colors.textDim,
							}}
							data-testid="crew-roster-hosted-empty-notice"
						>
							<p>
								No mirrored Crew roster personas are currently available from {hostedHostLabel}.
							</p>
						</div>
					)}

					{effectiveLoading && effectiveRoster.length === 0 ? (
						<div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3" aria-busy="true">
							{Array.from({ length: 6 }, (_, i) => (
								<SkeletonBox key={i} theme={theme} style={{ height: 132 }} />
							))}
						</div>
					) : viewMode === 'cards' ? (
						<div
							className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3"
							data-testid="crew-roster-cards"
						>
							{pager.pageItems.map((profile) => {
								const visual = getCrewEngagementVisual(
									profile.engagementStatus,
									theme,
									colorBlindMode
								);
								const squadColor = getCrewSquadColor(profile.squad, theme, colorBlindMode);
								const personaTokens = getCrewPersonaTokens(profile.id, theme, colorBlindMode);
								return (
									<article
										key={profile.id}
										className="rounded-lg border p-3.5 flex flex-col justify-between gap-3 transition-colors"
										style={{
											backgroundColor: theme.colors.bgSidebar,
											borderColor: theme.colors.border,
											borderLeftWidth: 3,
											borderLeftColor: personaTokens.solid,
										}}
										data-testid={`crew-roster-card-${profile.id}`}
									>
										<div className="space-y-2">
											<div className="flex items-start justify-between gap-2">
												<button
													type="button"
													disabled={isViewingHostedPeer}
													title={isViewingHostedPeer ? effectiveReadOnlyReason : undefined}
													onClick={() => {
														if (!isViewingHostedPeer) setSelectedPersonaId(profile.id);
													}}
													className="flex items-center gap-2.5 text-left min-w-0 flex-1 disabled:cursor-default"
												>
													<CrewAvatar
														profile={profile}
														theme={theme}
														colorBlindMode={colorBlindMode}
														size={44}
													/>
													<div className="min-w-0">
														<div
															className="text-sm font-semibold truncate flex items-center gap-1.5"
															style={{ color: theme.colors.textMain }}
														>
															{colorBlindMode && (
																<CrewPersonaGlyph
																	kind={personaTokens.glyphKind}
																	color={personaTokens.solid}
																	size={10}
																/>
															)}
															<span className="truncate">{profile.displayName}</span>
														</div>
														<div
															className="text-xs truncate"
															style={{ color: theme.colors.textDim }}
														>
															{getPersonaSubtitle(profile)}
														</div>
													</div>
												</button>

												<span
													className="inline-flex items-center gap-1 text-2xs px-1.5 py-0.5 rounded border shrink-0 font-medium"
													style={{
														backgroundColor: theme.colors.bgMain,
														borderColor: theme.colors.border,
														color: visual.color,
													}}
													title={visual.tooltip}
												>
													<CrewStatusIcon
														tone={visual.tone}
														color={visual.color}
														className="w-2.5 h-2.5"
													/>
													{visual.label}
												</span>
											</div>

											<p className="text-xs line-clamp-2" style={{ color: theme.colors.textDim }}>
												{profile.roleSummary}
											</p>

											<div className="flex flex-wrap items-center justify-between gap-2 pt-1">
												<span
													className="text-2xs px-1.5 py-0.5 rounded border"
													style={{
														backgroundColor: theme.colors.bgMain,
														borderColor: theme.colors.border,
														color: squadColor,
													}}
												>
													{profile.squad}
												</span>
												{(() => {
													const vvu = profile.vvuStats ?? {
														totalVvu: 0,
														runsCount: 0,
														projectsCount: 0,
														sparkline: [],
														lastRunAtMs: null,
													};
													const vvuTooltip =
														vvu.runsCount > 0
															? `${formatVvuNumber(vvu.totalVvu)} Verified Value Units generated across ${vvu.runsCount} run${vvu.runsCount === 1 ? '' : 's'} in ${vvu.projectsCount} project${vvu.projectsCount === 1 ? '' : 's'}`
															: 'No local runs recorded for this agent yet';
													return (
														<div
															className="flex items-center gap-2 min-w-0"
															title={vvuTooltip}
															data-testid={`crew-roster-vvu-${profile.id}`}
														>
															<div className="text-right leading-tight">
																<div
																	className="text-2xs font-semibold tabular-nums"
																	style={{
																		color:
																			vvu.totalVvu > 0
																				? theme.colors.textMain
																				: theme.colors.textDim,
																	}}
																>
																	{formatVvuNumber(vvu.totalVvu)} VVU
																</div>
																<div className="text-2xs" style={{ color: theme.colors.textDim }}>
																	Value Units Generated
																	{vvu.runsCount > 0
																		? ` · ${vvu.runsCount} run${vvu.runsCount === 1 ? '' : 's'}`
																		: ''}
																</div>
															</div>
															{vvu.sparkline.length >= 2 && (
																<Sparkline
																	data={vvu.sparkline}
																	width={56}
																	height={18}
																	color={squadColor}
																	showEndDot={false}
																/>
															)}
														</div>
													);
												})()}
											</div>
										</div>

										<div
											className="flex items-center justify-between gap-2 pt-2 border-t"
											style={{ borderColor: theme.colors.border }}
										>
											{isViewingHostedPeer ? (
												<span className="text-2xs" style={{ color: theme.colors.textDim }}>
													Read-only mirror
												</span>
											) : (
												<button
													type="button"
													onClick={() => setSelectedPersonaId(profile.id)}
													className="text-xs font-medium hover:underline"
													style={{
														color: getCrewSemanticTextColor('accent', theme, colorBlindMode),
													}}
													data-testid={`crew-open-dossier-${profile.id}`}
												>
													Open Dossier
												</button>
											)}

											<button
												type="button"
												disabled={effectiveReadOnly}
												title={effectiveReadOnly ? effectiveReadOnlyReason : undefined}
												onClick={() => {
													if (effectiveReadOnly) return;
													void applyRosterAction({
														action: profile.hired ? 'bench' : 'hire',
														personaId: profile.id,
													});
												}}
												className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs font-medium disabled:opacity-45 disabled:cursor-not-allowed"
												style={{
													backgroundColor: profile.hired
														? theme.colors.bgActivity
														: theme.colors.accent,
													borderColor: profile.hired ? theme.colors.border : theme.colors.accent,
													color: profile.hired
														? theme.colors.textMain
														: theme.colors.accentForeground,
												}}
												data-testid={`crew-hire-btn-${profile.id}`}
											>
												{profile.hired ? (
													<>
														<UserMinus className="w-3 h-3" aria-hidden="true" />
														Bench
													</>
												) : (
													<>
														<UserPlus className="w-3 h-3" aria-hidden="true" />
														Hire
													</>
												)}
											</button>
										</div>
									</article>
								);
							})}
						</div>
					) : (
						<div
							className="rounded-lg border overflow-x-auto"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: theme.colors.border,
							}}
							data-testid="crew-roster-table"
						>
							<table className="w-full text-left border-collapse text-xs">
								<thead>
									<tr
										className="border-b"
										style={{
											borderColor: theme.colors.border,
											backgroundColor: theme.colors.bgMain,
										}}
									>
										<SortableTh
											columnKey="name"
											label="Persona"
											sortKey={sortKey}
											direction={direction}
											onSort={toggleSort}
											theme={theme}
											className="py-2 px-3"
										/>
										<SortableTh
											columnKey="squad"
											label="Squad"
											sortKey={sortKey}
											direction={direction}
											onSort={toggleSort}
											theme={theme}
											className="py-2 px-3"
										/>
										<SortableTh
											columnKey="status"
											label="Status"
											sortKey={sortKey}
											direction={direction}
											onSort={toggleSort}
											theme={theme}
											className="py-2 px-3"
										/>
										<SortableTh
											columnKey="vvu"
											label="Value Units Generated"
											sortKey={sortKey}
											direction={direction}
											onSort={toggleSort}
											theme={theme}
											className="py-2 px-3"
										/>
										<SortableTh
											columnKey="rigor"
											label="Rigor"
											sortKey={sortKey}
											direction={direction}
											onSort={toggleSort}
											theme={theme}
											className="py-2 px-3"
										/>
										<th
											className="py-2 px-3 font-medium text-right"
											style={{ color: theme.colors.textDim }}
										>
											Actions
										</th>
									</tr>
								</thead>
								<tbody>
									{pager.pageItems.map((profile) => {
										const visual = getCrewEngagementVisual(
											profile.engagementStatus,
											theme,
											colorBlindMode
										);
										const personaTokens = getCrewPersonaTokens(profile.id, theme, colorBlindMode);
										return (
											<tr
												key={profile.id}
												className="border-b last:border-b-0"
												style={{ borderColor: theme.colors.border }}
											>
												<td
													className="py-2 px-3"
													style={{
														borderLeftWidth: 3,
														borderLeftStyle: 'solid',
														borderLeftColor: personaTokens.solid,
													}}
												>
													<button
														type="button"
														disabled={isViewingHostedPeer}
														title={isViewingHostedPeer ? effectiveReadOnlyReason : undefined}
														onClick={() => {
															if (!isViewingHostedPeer) setSelectedPersonaId(profile.id);
														}}
														className="flex items-center gap-2 text-left disabled:cursor-default"
													>
														<CrewAvatar
															profile={profile}
															theme={theme}
															colorBlindMode={colorBlindMode}
															size={26}
														/>
														<div>
															<div
																className="font-semibold"
																style={{ color: theme.colors.textMain }}
															>
																{profile.displayName}
															</div>
															<div className="text-2xs" style={{ color: theme.colors.textDim }}>
																{getPersonaSubtitle(profile)}
															</div>
														</div>
													</button>
												</td>
												<td className="py-2 px-3" style={{ color: theme.colors.textDim }}>
													{profile.squad}
												</td>
												<td className="py-2 px-3">
													<span
														className="inline-flex items-center gap-1 text-2xs font-medium"
														style={{ color: visual.color }}
														title={visual.tooltip}
													>
														<CrewStatusIcon tone={visual.tone} color={visual.color} />
														{visual.label}
													</span>
												</td>
												<td className="py-2 px-3 tabular-nums">
													<div className="inline-flex items-center gap-2">
														<span
															className="font-medium"
															style={{
																color:
																	(profile.vvuStats?.totalVvu ?? 0) > 0
																		? theme.colors.textMain
																		: theme.colors.textDim,
															}}
														>
															{formatVvuNumber(profile.vvuStats?.totalVvu ?? 0)} VVU
														</span>
														{(profile.vvuStats?.runsCount ?? 0) > 0 && (
															<span className="text-2xs" style={{ color: theme.colors.textDim }}>
																({profile.vvuStats!.runsCount}r / {profile.vvuStats!.projectsCount}
																p)
															</span>
														)}
													</div>
												</td>
												<td className="py-2 px-3 text-2xs" style={{ color: theme.colors.textDim }}>
													{profile.rigorLevel}
												</td>
												<td className="py-2 px-3 text-right">
													<div className="inline-flex items-center gap-2">
														{!isViewingHostedPeer && (
															<button
																type="button"
																onClick={() => setSelectedPersonaId(profile.id)}
																className="text-2xs font-medium hover:underline"
																style={{
																	color: getCrewSemanticTextColor('accent', theme, colorBlindMode),
																}}
															>
																Dossier
															</button>
														)}
														<button
															type="button"
															disabled={effectiveReadOnly}
															title={effectiveReadOnly ? effectiveReadOnlyReason : undefined}
															onClick={() => {
																if (effectiveReadOnly) return;
																void applyRosterAction({
																	action: profile.hired ? 'bench' : 'hire',
																	personaId: profile.id,
																});
															}}
															className="px-2 py-0.5 rounded border text-2xs disabled:opacity-45 disabled:cursor-not-allowed"
															style={{
																backgroundColor: theme.colors.bgActivity,
																borderColor: theme.colors.border,
																color: theme.colors.textMain,
															}}
														>
															{profile.hired ? 'Bench' : 'Hire'}
														</button>
													</div>
												</td>
											</tr>
										);
									})}
								</tbody>
							</table>
						</div>
					)}
				</>
			)}
		</div>
	);
}
