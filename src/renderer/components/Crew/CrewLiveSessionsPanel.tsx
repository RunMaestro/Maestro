/**
 * CrewLiveSessionsPanel - Live Maestro Sessions & Active Agents inspector for Crew HQ Live Stage.
 *
 * Surfaces all local/open Maestro sessions on this install (scaling cleanly from 1 to dozens of
 * sessions with active-first sorting, Active Only filter, and live search) and supports clicking
 * into any session to inspect:
 * - Operating Crew personas (detected live from `[CREW-DRAFT]`, `SKILL.md` reads, wire envelopes,
 *   subagent roles, and prompts) with avatars and 1-click Dossier links.
 * - Active agent tabs with accurate elapsed timers, provider/model, current task prompt,
 *   rich Tool Invocations & Commands (actual shell commands, file paths, subagent roles/briefs,
 *   and expandable output previews), live reasoning, Auto Run progress, and queued tasks.
 *
 * Hard invariants:
 * - Zero hardcoded hex colors (strictly `theme.colors.*` + `getCrewSemanticColor`).
 * - Zero raw HTML injection (declarative React text nodes only).
 * - Never redacts the user's own live session names, workspaces, prompts, or tool targets.
 * - Honors `paused` (freezes 1s elapsed timer and spinning icons when Crew HQ is hidden/blurred).
 */

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
	Activity,
	AlertTriangle,
	ArrowLeft,
	Bot,
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	Clock,
	ExternalLink,
	FileText,
	Folder,
	GitBranch,
	Layers,
	ListOrdered,
	Loader2,
	Play,
	Sparkles,
	Terminal,
	Users,
	Wrench,
} from 'lucide-react';
import type { AITab, BatchRunState, QueuedItem, Session, Theme } from '../../types';
import type {
	CrewGraphModel,
	CrewPersonaProfile,
	CrewTaskSession,
} from '../../../shared/crew/types';
import { tabLastLogAt } from '../../../shared/parkedTranscript';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { reportedInputTokens } from '../../../shared/modelUsage';
import {
	formatRelativeTime,
	formatTokensCompact,
	getBasename,
	truncateAtWordBoundary,
} from '../../../shared/formatters';
import { useSessionStore } from '../../stores/sessionStore';
import { useTabStore } from '../../stores/tabStore';
import { useBatchStore } from '../../stores/batchStore';
import { useThoughtStreamStore, type ThoughtBuffer } from '../../stores/thoughtStreamStore';
import { useCrewStore } from '../../stores/crewStore';
import {
	crewWorkspaceHashCacheKey,
	getCachedCrewWorkspaceHash,
	normalizeWorkspacePathForHash,
	resolveCrewWorkspaceHash,
} from '../../utils/crewWorkspaceHash';
import { isSessionRemote } from '../../utils/sessionHelpers';
import { getInspectableTabs } from './crewStageHelpers';
import { FilterInput } from '../ui/FilterInput';
import {
	CrewAvatar,
	CrewStatusIcon,
	getCrewSemanticColor,
	getCrewSemanticTextColor,
	sanitizeBoardDisplayText,
} from './crewTheme';
import { transparentize } from '../../../shared/colorContrast';
import {
	detectSessionOperatingPersonas,
	detectTabOperatingPersonas,
	extractTabCrewBadge,
	extractTabCurrentTask,
	extractTabLatestAssistantSummary,
	extractTabLatestReasoning,
	extractTabToolInvocations,
	formatElapsedDurationMs,
	formatToolInvocationOneLine,
	type DetectedOperatingPersona,
	type DetectedTabCrewBadge,
} from './crewLiveActivity';
import { CrewSessionRosterTab } from './CrewSessionRosterTab';

export { extractTabCrewBadge, extractTabCurrentTask, type DetectedTabCrewBadge };

export type CrewSessionSubTab = 'roster' | 'agents' | 'workflow' | 'board';

export interface CrewLiveSessionsPanelProps {
	theme: Theme;
	colorBlindMode: boolean;
	paused: boolean;
	linkedTasks: readonly CrewTaskSession[];
	activeTask?: CrewTaskSession | null;
	activeGraph?: CrewGraphModel | null;
	banterEnabled?: boolean;
	activePokeBubble?: {
		personaId: string;
		displayName: string;
		text: string;
		createdAtMs: number;
	} | null;
	onDismissPokeBubble?: () => void;
	onDeskPoke?: (profile: CrewPersonaProfile) => void;
	activeSubTab?: CrewSessionSubTab;
	onActiveSubTabChange?: (tab: CrewSessionSubTab) => void;
	faultCount?: number;
	openPushbackCount?: number;
	boardStepCount?: number;
	workflowTabSlot?: ReactNode;
	boardStreamTabSlot?: ReactNode;
	onSelectCrewTask?: (taskId: string) => void;
	onOpenDossier?: (personaId: string) => void;
	onParkForTabJump?: () => void;
}

function getTabQueuedItems(session: Session, tabId: string): QueuedItem[] {
	return (session.executionQueue ?? []).filter((item) => item.tabId === tabId);
}

export interface SessionStatusSummary {
	isActive: boolean;
	busyTabCount: number;
	totalTabCount: number;
	queuedCount: number;
	autoRunActive: boolean;
	hasError: boolean;
	tone: 'accent' | 'warning' | 'error' | 'dim';
	label: string;
	rank: number;
	activitySummary: string;
	crewBadge: DetectedTabCrewBadge | null;
	operatingPersonas: DetectedOperatingPersona[];
	thinkingStartTime: number | null;
	lastActivityAt: number;
}

export function summarizeLiveSession(
	session: Session,
	batchState: BatchRunState | undefined,
	buffer: ThoughtBuffer | undefined,
	roster: readonly CrewPersonaProfile[] = []
): SessionStatusSummary {
	const tabs = getInspectableTabs(session);
	const busyTabs = tabs.filter((t) => t.state === 'busy');
	const busyTabCount = busyTabs.length;
	const queuedCount = (session.executionQueue ?? []).length;
	const autoRunActive = Boolean(batchState?.isRunning || session.cliActivity);
	const isSessionBusy = session.state === 'busy' || busyTabCount > 0;
	const isActive = isSessionBusy || autoRunActive;
	const hasError = session.state === 'error' || tabs.some((t) => Boolean(t.agentError));

	let tone: SessionStatusSummary['tone'] = 'dim';
	let label = 'Idle';
	let rank = 3;
	if (isSessionBusy) {
		tone = 'accent';
		label = busyTabCount > 1 ? `Working (${busyTabCount})` : 'Working';
		rank = 0;
	} else if (autoRunActive) {
		tone = 'accent';
		label = batchState?.isStopping ? 'Auto Run (Stopping)' : 'Auto Run';
		rank = 0;
	} else if (queuedCount > 0) {
		tone = 'warning';
		label = `Queued (${queuedCount})`;
		rank = 1;
	} else if (hasError) {
		tone = 'error';
		label = 'Error';
		rank = 2;
	}

	// Earliest active thinkingStartTime across busy tabs (or session if busy)
	let thinkingStartTime: number | null =
		isSessionBusy && typeof session.thinkingStartTime === 'number' && session.thinkingStartTime > 0
			? session.thinkingStartTime
			: null;
	for (const tab of busyTabs) {
		if (
			typeof tab.thinkingStartTime === 'number' &&
			tab.thinkingStartTime > 0 &&
			(thinkingStartTime === null || tab.thinkingStartTime < thinkingStartTime)
		) {
			thinkingStartTime = tab.thinkingStartTime;
		}
	}

	// Detect Crew squad badge and operating personas
	let crewBadge: DetectedTabCrewBadge | null = null;
	for (const tab of [...busyTabs, ...tabs]) {
		crewBadge = extractTabCrewBadge(tab);
		if (crewBadge) break;
	}
	const operatingPersonas = detectSessionOperatingPersonas(session, buffer, roster);

	// Most recent activity timestamp for tie-breaking
	let lastActivityAt = session.createdAt ?? 0;
	if (buffer?.lastAppendAt && buffer.lastAppendAt > lastActivityAt) {
		lastActivityAt = buffer.lastAppendAt;
	}
	if (thinkingStartTime && thinkingStartTime > lastActivityAt) {
		lastActivityAt = thinkingStartTime;
	}
	for (const tab of tabs) {
		lastActivityAt = Math.max(lastActivityAt, tabLastLogAt(tab) ?? 0);
	}

	// Find the most recent meaningful tool invocation across busy tabs (or active tab)
	const primaryTabs = busyTabs.length > 0 ? busyTabs : tabs.slice(0, 1);
	let latestToolLine: string | null = null;
	let latestToolTs = 0;
	for (const tab of primaryTabs) {
		const invs = extractTabToolInvocations(tab, buffer, tabs.length, 4);
		const last = invs.length > 0 ? invs[invs.length - 1] : null;
		if (last && !last.isBareWrapper && last.timestamp >= latestToolTs) {
			latestToolTs = last.timestamp;
			latestToolLine = formatToolInvocationOneLine(last, 120);
		}
	}

	// Compute concise "what it's doing right now" preview line
	let activitySummary = 'Ready for work';
	if (isSessionBusy && latestToolLine) {
		activitySummary = latestToolLine;
	} else if (autoRunActive && batchState?.isRunning) {
		const docName = batchState.documents[batchState.currentDocumentIndex] ?? 'Auto Run';
		const safeDoc = sanitizeBoardDisplayText(docName);
		activitySummary = `Auto Run: ${safeDoc} (${batchState.completedTasksAcrossAllDocs}/${batchState.totalTasksAcrossAllDocs} tasks)`;
	} else if (session.cliActivity) {
		const safePlaybook = sanitizeBoardDisplayText(session.cliActivity.playbookName);
		activitySummary = `CLI Playbook: ${safePlaybook}`;
	} else if (isSessionBusy && session.statusMessage) {
		activitySummary = truncateAtWordBoundary(sanitizeBoardDisplayText(session.statusMessage), 120);
	} else if (isSessionBusy && busyTabs.length > 0) {
		const reasoning = extractTabLatestReasoning(busyTabs[0], buffer, tabs.length, 110);
		const taskText = extractTabCurrentTask(busyTabs[0], 110);
		if (reasoning) {
			activitySummary = `Thinking: ${reasoning}`;
		} else if (taskText) {
			activitySummary = `Working on: ${taskText}`;
		} else {
			activitySummary = 'Processing active agent turn';
		}
	} else if (queuedCount > 0) {
		const firstQueued = session.executionQueue[0];
		const preview = firstQueued?.command ?? firstQueued?.text ?? 'Queued task';
		activitySummary = `Queued: ${truncateAtWordBoundary(sanitizeBoardDisplayText(preview), 110)}`;
	} else if (hasError) {
		const errTab = tabs.find((t) => t.agentError?.message);
		activitySummary = errTab?.agentError?.message
			? truncateAtWordBoundary(sanitizeBoardDisplayText(errTab.agentError.message), 110)
			: 'Agent reported an error';
	} else if (latestToolLine) {
		activitySummary = `Last tool: ${latestToolLine}`;
	} else if (tabs.length > 0) {
		const activeTab = tabs.find((t) => t.id === session.activeTabId) ?? tabs[0];
		const lastTask = activeTab ? extractTabCurrentTask(activeTab, 110) : null;
		if (lastTask) {
			activitySummary = `Last: ${lastTask}`;
		}
	}

	return {
		isActive,
		busyTabCount,
		totalTabCount: tabs.length,
		queuedCount,
		autoRunActive,
		hasError,
		tone,
		label,
		rank,
		activitySummary,
		crewBadge,
		operatingPersonas,
		thinkingStartTime,
		lastActivityAt,
	};
}

export function CrewLiveSessionsPanel({
	theme,
	colorBlindMode,
	paused,
	linkedTasks,
	activeTask = null,
	activeGraph = null,
	banterEnabled = false,
	activePokeBubble = null,
	onDismissPokeBubble,
	onDeskPoke,
	activeSubTab,
	onActiveSubTabChange,
	faultCount = 0,
	openPushbackCount = 0,
	boardStepCount = 0,
	workflowTabSlot,
	boardStreamTabSlot,
	onSelectCrewTask,
	onOpenDossier,
	onParkForTabJump,
}: CrewLiveSessionsPanelProps) {
	const sessions = useSessionStore((s) => s.sessions);
	const batchRunStates = useBatchStore((s) => s.batchRunStates);
	const thoughtBuffers = useThoughtStreamStore((s) => s.buffers);
	const roster = useCrewStore((s) => s.roster);

	const selectedLiveSessionId = useCrewStore((s) => s.selectedLiveSessionId);
	const setSelectedLiveSessionId = useCrewStore((s) => s.setSelectedLiveSessionId);

	const [filterMode, setFilterMode] = useState<'all' | 'active'>('all');
	const [searchQuery, setSearchQuery] = useState('');
	const [expandedToolIds, setExpandedToolIds] = useState<Set<string>>(() => new Set());
	const [nowMs, setNowMs] = useState(() => Date.now());
	const [internalSessionTab, setInternalSessionTab] = useState<CrewSessionSubTab>('roster');

	const currentSessionTab: CrewSessionSubTab = activeSubTab ?? internalSessionTab;
	const setCurrentSessionTab = useCallback(
		(next: CrewSessionSubTab) => {
			if (onActiveSubTabChange) {
				onActiveSubTabChange(next);
			} else {
				setInternalSessionTab(next);
			}
		},
		[onActiveSubTabChange]
	);

	// Always land on Team Roster first whenever drilling into a session
	useEffect(() => {
		if (selectedLiveSessionId) {
			setCurrentSessionTab('roster');
		}
	}, [selectedLiveSessionId, setCurrentSessionTab]);

	const rosterById = useMemo(() => new Map(roster.map((p) => [p.id.toLowerCase(), p])), [roster]);

	const toggleToolExpanded = useCallback((toolId: string) => {
		setExpandedToolIds((prev) => {
			const next = new Set(prev);
			if (next.has(toolId)) next.delete(toolId);
			else next.add(toolId);
			return next;
		});
	}, []);

	// Key resolved workspace hashes by locality + normalized directory path (never by session ID alone),
	// so changing cwd or mixing local vs SSH remote sessions with identical paths never cross-pollinates.
	const [workspaceHashesByPath, setWorkspaceHashesByPath] = useState<Record<string, string>>({});

	useEffect(() => {
		let cancelled = false;
		const unresolved = new Map<string, { normalizedPath: string; isRemote: boolean }>();
		const immediate: Record<string, string> = {};
		for (const session of sessions) {
			const normalizedPath = normalizeWorkspacePathForHash(session.cwd || session.projectRoot);
			if (!normalizedPath) continue;
			const isRemote = isSessionRemote(session);
			const cacheKey = crewWorkspaceHashCacheKey(normalizedPath, isRemote);
			const cached = getCachedCrewWorkspaceHash(normalizedPath, { isRemote });
			if (cached) {
				immediate[cacheKey] = cached;
			} else {
				unresolved.set(cacheKey, { normalizedPath, isRemote });
			}
		}
		if (Object.keys(immediate).length > 0) {
			setWorkspaceHashesByPath((prev) => {
				let changed = false;
				for (const [key, val] of Object.entries(immediate)) {
					if (prev[key] !== val) {
						changed = true;
						break;
					}
				}
				return changed ? { ...prev, ...immediate } : prev;
			});
		}
		if (unresolved.size === 0) return;
		void Promise.all(
			Array.from(unresolved.entries()).map(async ([cacheKey, item]) => ({
				cacheKey,
				hash: await resolveCrewWorkspaceHash(item.normalizedPath, {
					isRemote: item.isRemote,
				}).catch(() => undefined),
			}))
		).then((results) => {
			if (cancelled) return;
			const resolvedMap: Record<string, string> = {};
			for (const r of results) {
				if (r.hash) resolvedMap[r.cacheKey] = r.hash;
			}
			if (Object.keys(resolvedMap).length > 0) {
				setWorkspaceHashesByPath((prev) => ({ ...prev, ...resolvedMap }));
			}
		});
		return () => {
			cancelled = true;
		};
	}, [sessions]);

	const summarizedSessions = useMemo(() => {
		return sessions
			.map((session) => {
				const batch = batchRunStates[session.id];
				const buffer = thoughtBuffers[session.id];
				const summary = summarizeLiveSession(session, batch, buffer, roster);
				const normalizedWsPath = normalizeWorkspacePathForHash(session.cwd || session.projectRoot);
				const isRemote = isSessionRemote(session);
				const cacheKey = crewWorkspaceHashCacheKey(normalizedWsPath, isRemote);
				const sessionWsHash = normalizedWsPath
					? (getCachedCrewWorkspaceHash(normalizedWsPath, { isRemote }) ??
						workspaceHashesByPath[cacheKey])
					: undefined;
				// Match explicit maestroSessionId first; never claim a board bound to another session
				// or link boards by workspace basename alone. Unbound boards match canonical workspaceHash.
				const matchingCrewTasks = linkedTasks.filter((t) => {
					if (t.maestroSessionId) {
						return t.maestroSessionId === session.id;
					}
					return Boolean(sessionWsHash && t.workspaceHash === sessionWsHash);
				});
				return {
					session,
					batch,
					buffer,
					summary,
					matchingCrewTasks,
				};
			})
			.sort((a, b) => {
				if (a.summary.rank !== b.summary.rank) return a.summary.rank - b.summary.rank;
				if (a.summary.lastActivityAt !== b.summary.lastActivityAt) {
					return b.summary.lastActivityAt - a.summary.lastActivityAt;
				}
				return a.session.name.localeCompare(b.session.name);
			});
	}, [sessions, batchRunStates, thoughtBuffers, roster, linkedTasks, workspaceHashesByPath]);

	const activeSessionCount = useMemo(
		() => summarizedSessions.filter((item) => item.summary.isActive).length,
		[summarizedSessions]
	);
	const totalBusyTabs = useMemo(
		() => summarizedSessions.reduce((acc, item) => acc + item.summary.busyTabCount, 0),
		[summarizedSessions]
	);
	const totalAutoRuns = useMemo(
		() => summarizedSessions.filter((item) => item.summary.autoRunActive).length,
		[summarizedSessions]
	);

	// 1-second elapsed timer ONLY while at least one session is actively working and Crew HQ is visible
	useEffect(() => {
		if (paused || activeSessionCount === 0) return;
		setNowMs(Date.now());
		const id = setInterval(() => setNowMs(Date.now()), 1000);
		return () => clearInterval(id);
	}, [paused, activeSessionCount]);

	const selectedItem = useMemo(() => {
		if (!selectedLiveSessionId) return null;
		return summarizedSessions.find((item) => item.session.id === selectedLiveSessionId) ?? null;
	}, [selectedLiveSessionId, summarizedSessions]);

	// Clear stale drill-down if the session was deleted
	useEffect(() => {
		if (selectedLiveSessionId && !selectedItem) {
			setSelectedLiveSessionId(null);
		}
	}, [selectedLiveSessionId, selectedItem, setSelectedLiveSessionId]);

	// Resolve the inspected session's matched task; if a session's workspace hash resolves after
	// drilling in while an unrelated task is still selected, select the session's first matched task.
	const matchedSessionTask = useMemo(() => {
		if (!selectedItem || selectedItem.matchingCrewTasks.length === 0 || !activeTask) {
			return null;
		}
		return selectedItem.matchingCrewTasks.find((t) => t.taskId === activeTask.taskId) ?? null;
	}, [selectedItem, activeTask]);

	useEffect(() => {
		if (!selectedItem || selectedItem.matchingCrewTasks.length === 0) return;
		if (!matchedSessionTask && onSelectCrewTask) {
			onSelectCrewTask(selectedItem.matchingCrewTasks[0].taskId);
		}
	}, [selectedItem, matchedSessionTask, onSelectCrewTask]);

	const filteredSessions = useMemo(() => {
		const q = searchQuery.trim().toLowerCase();
		return summarizedSessions.filter((item) => {
			if (filterMode === 'active' && !item.summary.isActive && item.summary.queuedCount === 0) {
				return false;
			}
			if (!q) return true;
			const providerName = getAgentDisplayName(item.session.toolType).toLowerCase();
			const workspaceName = getBasename(item.session.cwd || '').toLowerCase();
			const personaNames = item.summary.operatingPersonas
				.map((p) => `${p.displayName} ${p.alterEgoName}`)
				.join(' ')
				.toLowerCase();
			const haystack =
				`${item.session.name} ${providerName} ${workspaceName} ${personaNames} ${item.summary.activitySummary}`.toLowerCase();
			return haystack.includes(q);
		});
	}, [summarizedSessions, filterMode, searchQuery]);

	const handleJumpToSession = useCallback(
		(sessionId: string, tabId?: string) => {
			useSessionStore.getState().setActiveSessionId(sessionId);
			if (tabId) {
				useTabStore.getState().selectTab(tabId);
			}
			onParkForTabJump?.();
		},
		[onParkForTabJump]
	);

	const handleDrillIntoSession = useCallback(
		(sessionId: string, matchingTasks: readonly CrewTaskSession[]) => {
			setSelectedLiveSessionId(sessionId);
			if (matchingTasks.length > 0 && onSelectCrewTask) {
				onSelectCrewTask(matchingTasks[0].taskId);
			}
		},
		[setSelectedLiveSessionId, onSelectCrewTask]
	);

	// Hide gracefully when no Maestro sessions are hydrated (keeps isolated unit tests clean)
	if (sessions.length === 0) {
		return null;
	}

	const accentTextColor = getCrewSemanticTextColor('accent', theme, colorBlindMode, [
		theme.colors.bgMain,
		theme.colors.bgSidebar,
		theme.colors.bgActivity,
		transparentize(theme.colors.accent, theme.colors.bgMain, 0.18),
	]);

	// =========================================================================
	// Level 2: Session Drill-Down View (Operating Personas, Agents, Commands)
	// =========================================================================
	if (selectedItem) {
		const { session, batch, buffer, summary, matchingCrewTasks } = selectedItem;
		const displayName = sanitizeBoardDisplayText(session.name);
		const workspaceName = getBasename(session.cwd || session.projectRoot || '') || 'Workspace';
		const statusColor = getCrewSemanticColor(summary.tone, theme, colorBlindMode);
		const statusTextColor = getCrewSemanticTextColor(summary.tone, theme, colorBlindMode);
		const elapsedText = summary.isActive
			? formatElapsedDurationMs(summary.thinkingStartTime, nowMs)
			: null;

		const inspectableTabs = getInspectableTabs(session);
		const sortedTabs = [...inspectableTabs].sort((a, b) => {
			const score = (tab: AITab) => {
				if (tab.state === 'busy') return 0;
				if (getTabQueuedItems(session, tab.id).length > 0) return 1;
				if (tab.agentError) return 2;
				if (tab.id === session.activeTabId) return 3;
				return 4;
			};
			const diff = score(a) - score(b);
			if (diff !== 0) return diff;
			return (b.thinkingStartTime ?? b.createdAt) - (a.thinkingStartTime ?? a.createdAt);
		});

		const sessionTokens =
			(session.currentCycleTokens ?? 0) > 0
				? (session.currentCycleTokens ?? 0)
				: reportedInputTokens(session.toolType, session.usageStats) +
					(session.usageStats?.outputTokens ?? 0);

		return (
			<section
				aria-label={`Live session detail: ${displayName}`}
				className="rounded-lg border p-3 space-y-3"
				style={{
					backgroundColor: theme.colors.bgSidebar,
					borderColor: theme.colors.border,
				}}
				data-testid="crew-live-session-detail"
			>
				{/* Drill-down header & breadcrumb */}
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="flex flex-wrap items-center gap-2 min-w-0">
						<button
							type="button"
							onClick={() => setSelectedLiveSessionId(null)}
							className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs font-medium shrink-0"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							data-testid="crew-live-session-back-btn"
						>
							<ArrowLeft className="w-3 h-3" aria-hidden="true" />
							All Sessions ({sessions.length})
						</button>

						<div className="flex flex-wrap items-center gap-1.5 min-w-0">
							<span
								className="text-sm font-semibold truncate"
								style={{ color: theme.colors.textMain }}
							>
								{displayName}
							</span>
							<span
								className="text-2xs px-1.5 py-0.5 rounded border shrink-0"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
									color: theme.colors.textDim,
								}}
							>
								{getAgentDisplayName(session.toolType)}
							</span>
							<span
								className="inline-flex items-center gap-1 text-2xs font-semibold px-1.5 py-0.5 rounded border shrink-0"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: statusColor,
									color: statusTextColor,
								}}
								data-testid="crew-live-detail-status"
							>
								<CrewStatusIcon
									tone={summary.tone}
									spinning={summary.isActive && !paused}
									color={statusTextColor}
									className="w-2.5 h-2.5"
								/>
								<span>{summary.label}</span>
								{elapsedText && <span className="tabular-nums">· {elapsedText}</span>}
							</span>
						</div>
					</div>

					<div className="flex flex-wrap items-center gap-2 shrink-0">
						<span
							className="inline-flex items-center gap-1 text-2xs"
							style={{ color: theme.colors.textDim }}
						>
							<Folder className="w-3 h-3" aria-hidden="true" />
							{workspaceName}
						</span>
						{sessionTokens > 0 && (
							<span
								className="text-2xs font-mono tabular-nums"
								style={{ color: theme.colors.textDim }}
							>
								{formatTokensCompact(sessionTokens)} tok
							</span>
						)}
						<button
							type="button"
							onClick={() => handleJumpToSession(session.id)}
							className="inline-flex items-center gap-1 px-2.5 py-1 rounded text-2xs font-medium"
							style={{
								backgroundColor: theme.colors.accent,
								color: theme.colors.accentForeground,
							}}
							data-testid="crew-live-session-jump-btn"
						>
							<ExternalLink className="w-3 h-3" aria-hidden="true" />
							Jump to Session
						</button>
					</div>
				</div>

				{/* Active Auto Run / CLI Playbook Banner */}
				{(batch?.isRunning || session.cliActivity) && (
					<div
						className="rounded-md border p-2.5 space-y-1.5"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: theme.colors.accent,
						}}
						data-testid="crew-live-autorun-card"
					>
						<div className="flex flex-wrap items-center justify-between gap-2 text-xs">
							<div className="inline-flex items-center gap-1.5 font-semibold">
								<Play
									className="w-3.5 h-3.5"
									style={{ color: theme.colors.accent }}
									aria-hidden="true"
								/>
								<span style={{ color: theme.colors.textMain }}>
									{batch?.isRunning
										? `Auto Run: ${sanitizeBoardDisplayText(
												batch.documents[batch.currentDocumentIndex] ?? 'Running'
											)}`
										: `CLI Playbook: ${sanitizeBoardDisplayText(
												session.cliActivity?.playbookName ?? 'Running'
											)}`}
								</span>
							</div>
							<span className="text-2xs tabular-nums" style={{ color: theme.colors.textDim }}>
								{batch?.isRunning
									? `${batch.completedTasksAcrossAllDocs}/${batch.totalTasksAcrossAllDocs} tasks${
											batch.loopEnabled ? ` · Loop #${batch.loopIteration + 1}` : ''
										}`
									: session.cliActivity
										? `Started ${formatRelativeTime(session.cliActivity.startedAt)}`
										: ''}
							</span>
						</div>
						{batch?.isRunning &&
							(() => {
								const completed = batch.completedTasksAcrossAllDocs;
								const total = Math.max(1, batch.totalTasksAcrossAllDocs);
								const pct = Math.min(100, Math.round((completed / total) * 100));
								return (
									<div
										className="w-full h-1.5 rounded-full overflow-hidden"
										style={{ backgroundColor: theme.colors.bgActivity }}
									>
										<div
											className="h-full transition-all"
											style={{ width: `${pct}%`, backgroundColor: theme.colors.accent }}
										/>
									</div>
								);
							})()}
					</div>
				)}

				{/* Session View Tabs (Default: Team Roster -> click member for actions & metadata below) */}
				{(() => {
					const activeRosterMembersCount =
						summary.operatingPersonas.filter((p) => p.isWorking).length || summary.busyTabCount;
					const errorColor = getCrewSemanticTextColor('error', theme, colorBlindMode);
					const warningColor = getCrewSemanticTextColor('warning', theme, colorBlindMode);
					const sessionTabs: Array<{
						id: CrewSessionSubTab;
						label: string;
						icon: typeof Users;
						badge?: string;
						badgeColor?: string;
					}> = [
						{
							id: 'roster',
							label: 'Team Roster',
							icon: Users,
							badge:
								activeRosterMembersCount > 0 ? `${activeRosterMembersCount} active` : undefined,
							badgeColor: accentTextColor,
						},
						{
							id: 'agents',
							label: 'Agents & Tabs',
							icon: Bot,
							badge:
								summary.busyTabCount > 0
									? `${summary.busyTabCount}/${sortedTabs.length}`
									: String(sortedTabs.length),
						},
					];
					const hasScopedMatch = matchedSessionTask !== null;
					const hasMatchingGraph =
						hasScopedMatch && activeGraph?.taskId === matchedSessionTask.taskId;
					if (workflowTabSlot !== undefined) {
						sessionTabs.push({
							id: 'workflow',
							label: 'Workflow & Gates',
							icon: GitBranch,
							badge: hasScopedMatch
								? faultCount > 0
									? `${faultCount} fault${faultCount === 1 ? '' : 's'}`
									: openPushbackCount > 0
										? `${openPushbackCount} open`
										: undefined
								: undefined,
							badgeColor: hasScopedMatch
								? faultCount > 0
									? errorColor
									: openPushbackCount > 0
										? warningColor
										: undefined
								: undefined,
						});
					}
					if (boardStreamTabSlot !== undefined) {
						sessionTabs.push({
							id: 'board',
							label: 'Board Stream',
							icon: FileText,
							badge:
								hasScopedMatch && hasMatchingGraph && boardStepCount > 0
									? String(boardStepCount)
									: undefined,
						});
					}
					return (
						<div
							role="tablist"
							aria-label="Session views"
							className="flex flex-wrap items-center gap-1 border-b pb-2"
							style={{ borderColor: theme.colors.border }}
							data-testid="crew-session-tabs"
						>
							{sessionTabs.map((tabItem) => {
								const Icon = tabItem.icon;
								const isSelected = currentSessionTab === tabItem.id;
								return (
									<button
										key={tabItem.id}
										type="button"
										role="tab"
										aria-selected={isSelected}
										onClick={() => setCurrentSessionTab(tabItem.id)}
										className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border text-xs font-medium transition-colors cursor-pointer"
										style={{
											backgroundColor: isSelected ? theme.colors.accentDim : theme.colors.bgMain,
											borderColor: isSelected ? theme.colors.accent : theme.colors.border,
											color: isSelected ? accentTextColor : theme.colors.textMain,
										}}
										data-testid={`crew-session-tab-${tabItem.id}`}
									>
										<Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
										<span>{tabItem.label}</span>
										{tabItem.badge && (
											<span
												className="text-2xs px-1.5 py-0.5 rounded tabular-nums font-semibold"
												style={{
													backgroundColor: theme.colors.bgSidebar,
													color: tabItem.badgeColor ?? theme.colors.textDim,
												}}
											>
												{tabItem.badge}
											</span>
										)}
									</button>
								);
							})}
						</div>
					);
				})()}

				{/* Tab 1 (Default): Team Roster + Member Transactions & Metadata Inspector below */}
				{currentSessionTab === 'roster' &&
					(() => {
						const scopedActiveTask =
							matchingCrewTasks.length > 0
								? (matchingCrewTasks.find((t) => t.taskId === activeTask?.taskId) ??
									matchingCrewTasks[0] ??
									null)
								: null;
						const scopedActiveGraph =
							scopedActiveTask && activeGraph?.taskId === scopedActiveTask.taskId
								? activeGraph
								: null;
						return (
							<div role="tabpanel" aria-label="Team Roster">
								<CrewSessionRosterTab
									theme={theme}
									colorBlindMode={colorBlindMode}
									paused={paused}
									nowMs={nowMs}
									session={session}
									thoughtBuffers={thoughtBuffers}
									roster={roster}
									activeTask={scopedActiveTask}
									graph={scopedActiveGraph}
									banterEnabled={banterEnabled}
									activePokeBubble={activePokeBubble}
									onDismissPokeBubble={onDismissPokeBubble}
									onDeskPoke={onDeskPoke}
									onOpenDossier={onOpenDossier}
									onJumpToTab={handleJumpToSession}
								/>
							</div>
						);
					})()}

				{/* Tab 2: Agents & Tabs inside this Session */}
				{currentSessionTab === 'agents' && (
					<div role="tabpanel" aria-label="Agents and Tabs" className="space-y-3">
						<div className="space-y-2">
							<div className="flex items-center justify-between gap-2 text-2xs">
								<span
									className="font-semibold uppercase tracking-wide"
									style={{ color: theme.colors.textDim }}
								>
									Agents &amp; Tabs ({summary.busyTabCount} active · {sortedTabs.length} total)
								</span>
								{summary.queuedCount > 0 && (
									<span
										className="inline-flex items-center gap-1 font-medium"
										style={{ color: getCrewSemanticTextColor('warning', theme, colorBlindMode) }}
									>
										<ListOrdered className="w-3 h-3" aria-hidden="true" />
										{summary.queuedCount} queued
									</span>
								)}
							</div>

							{sortedTabs.length === 0 ? (
								<div
									className="rounded border p-3 text-xs"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor: theme.colors.border,
										color: theme.colors.textDim,
									}}
								>
									No AI agent tabs open in this session yet.
								</div>
							) : (
								<div className="grid grid-cols-1 lg:grid-cols-2 gap-2">
									{sortedTabs.map((tab, tabIdx) => {
										const isTabBusy = tab.state === 'busy';
										const queuedItems = getTabQueuedItems(session, tab.id);
										const toolInvocations = extractTabToolInvocations(
											tab,
											buffer,
											sortedTabs.length,
											8
										);
										const latestReasoning = extractTabLatestReasoning(
											tab,
											buffer,
											sortedTabs.length,
											150
										);
										const latestAssistant = extractTabLatestAssistantSummary(tab, 150);
										const crewBadge = extractTabCrewBadge(tab);
										const tabPersonas = detectTabOperatingPersonas(
											session,
											tab,
											buffer,
											roster,
											sortedTabs.length
										);
										const displayTask = extractTabCurrentTask(tab, 180);
										const tabName = sanitizeBoardDisplayText(
											tab.name || (tabIdx === 0 ? 'Main Agent' : `Tab ${tabIdx + 1}`)
										);
										const providerLabel = getAgentDisplayName(tab.turnProvider ?? session.toolType);
										const modelLabel = tab.turnModel ?? tab.customModel ?? null;
										const tabTone: 'accent' | 'warning' | 'error' | 'dim' = isTabBusy
											? 'accent'
											: tab.agentError
												? 'error'
												: queuedItems.length > 0
													? 'warning'
													: 'dim';
										const tabStatusColor = getCrewSemanticColor(tabTone, theme, colorBlindMode);
										const tabStatusTextColor = getCrewSemanticTextColor(
											tabTone,
											theme,
											colorBlindMode
										);
										const tabElapsed = isTabBusy
											? formatElapsedDurationMs(
													tab.thinkingStartTime ?? session.thinkingStartTime,
													nowMs
												)
											: null;
										const tabTokens =
											reportedInputTokens(tab.turnProvider ?? session.toolType, tab.usageStats) +
											(tab.usageStats?.outputTokens ?? 0);

										return (
											<div
												key={tab.id}
												className="rounded-md border p-2.5 space-y-2 flex flex-col justify-between"
												style={{
													backgroundColor: theme.colors.bgMain,
													borderColor: isTabBusy ? theme.colors.accent : theme.colors.border,
												}}
												data-testid={`crew-live-agent-tab-${tab.id}`}
											>
												<div className="space-y-2">
													{/* Tab top row */}
													<div className="flex items-start justify-between gap-2">
														<div className="min-w-0 space-y-1">
															<div className="flex flex-wrap items-center gap-1.5">
																<Bot
																	className="w-3.5 h-3.5 shrink-0"
																	style={{
																		color: isTabBusy ? theme.colors.accent : theme.colors.textDim,
																	}}
																	aria-hidden="true"
																/>
																<span
																	className="text-xs font-semibold truncate"
																	style={{ color: theme.colors.textMain }}
																>
																	{tabName}
																</span>
																<span
																	className="inline-flex items-center gap-1 text-2xs font-medium px-1.5 py-0.5 rounded border"
																	style={{
																		borderColor: tabStatusColor,
																		color: tabStatusTextColor,
																		backgroundColor: theme.colors.bgSidebar,
																	}}
																	data-testid={`crew-live-tab-status-${tab.id}`}
																>
																	<CrewStatusIcon
																		tone={tabTone}
																		spinning={isTabBusy && !paused}
																		color={tabStatusTextColor}
																		className="w-2.5 h-2.5"
																	/>
																	<span>
																		{isTabBusy
																			? 'Working'
																			: tab.agentError
																				? 'Error'
																				: queuedItems.length > 0
																					? `Queued (${queuedItems.length})`
																					: 'Idle'}
																	</span>
																	{tabElapsed && (
																		<span className="tabular-nums">· {tabElapsed}</span>
																	)}
																</span>
															</div>

															<div
																className="flex flex-wrap items-center gap-1.5 text-2xs"
																style={{ color: theme.colors.textDim }}
															>
																<span>{providerLabel}</span>
																{modelLabel && (
																	<span className="font-mono truncate max-w-[160px]">
																		· {sanitizeBoardDisplayText(modelLabel)}
																	</span>
																)}
																{tab.readOnlyMode && <span>· Plan / Read-Only</span>}
																{tabTokens > 0 && (
																	<span className="tabular-nums">
																		· {formatTokensCompact(tabTokens)} tok
																	</span>
																)}
																{crewBadge && (
																	<span
																		className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border font-medium"
																		style={{
																			backgroundColor: theme.colors.accentDim,
																			borderColor: theme.colors.accent,
																			color: accentTextColor,
																		}}
																		data-testid={`crew-live-tab-badge-${tab.id}`}
																	>
																		<Sparkles className="w-2.5 h-2.5" aria-hidden="true" />
																		{crewBadge.label}
																	</span>
																)}
															</div>

															{/* Personas detected operating on this tab */}
															{tabPersonas.length > 0 && (
																<div className="flex flex-wrap items-center gap-1 pt-0.5">
																	{tabPersonas.map((p) => {
																		const prof = rosterById.get(p.personaId.toLowerCase());
																		return (
																			<span
																				key={p.personaId}
																				className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-2xs font-medium"
																				style={{
																					backgroundColor: theme.colors.bgSidebar,
																					borderColor: isTabBusy
																						? theme.colors.accent
																						: theme.colors.border,
																					color: theme.colors.textMain,
																				}}
																			>
																				<CrewAvatar
																					profile={{
																						id: p.personaId,
																						displayName: p.displayName,
																						squad: p.squad,
																						avatarDataUrl: prof?.avatarDataUrl ?? null,
																					}}
																					theme={theme}
																					colorBlindMode={colorBlindMode}
																					size={14}
																				/>
																				<span>{p.displayName}</span>
																			</span>
																		);
																	})}
																</div>
															)}
														</div>

														<button
															type="button"
															onClick={() => handleJumpToSession(session.id, tab.id)}
															className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs font-medium shrink-0"
															style={{
																backgroundColor: theme.colors.bgActivity,
																borderColor: theme.colors.border,
																color: theme.colors.textMain,
															}}
															data-testid={`crew-live-open-tab-${tab.id}`}
														>
															<ExternalLink className="w-3 h-3" aria-hidden="true" />
															Open Tab
														</button>
													</div>

													{/* Current / Last Task */}
													<div
														className="rounded border px-2 py-1.5 text-xs space-y-0.5"
														style={{
															backgroundColor: theme.colors.bgSidebar,
															borderColor: theme.colors.border,
														}}
													>
														<div
															className="text-2xs font-semibold uppercase tracking-wide"
															style={{ color: theme.colors.textDim }}
														>
															{isTabBusy ? 'Working On' : 'Latest Task'}
														</div>
														<div
															className="text-xs break-words"
															style={{
																color: displayTask ? theme.colors.textMain : theme.colors.textDim,
															}}
														>
															{displayTask ?? 'No prompt sent in this tab yet.'}
														</div>
													</div>

													{/* Tool Invocations & Commands Feed (from tab.logs + thoughtStreamStore) */}
													{toolInvocations.length > 0 && (
														<div
															className="space-y-1"
															data-testid={`crew-live-tab-activity-${tab.id}`}
														>
															<div
																className="text-2xs font-semibold uppercase tracking-wide flex items-center justify-between"
																style={{ color: theme.colors.textDim }}
															>
																<span>
																	Tool Invocations &amp; Commands ({toolInvocations.length})
																</span>
																<span>Click row for details</span>
															</div>
															<ul className="space-y-1 max-h-52 overflow-y-auto">
																{toolInvocations.map((inv) => {
																	const isOpen = expandedToolIds.has(inv.id);
																	const evColor =
																		inv.status === 'failed'
																			? getCrewSemanticColor('error', theme, colorBlindMode)
																			: inv.status === 'completed'
																				? getCrewSemanticColor('success', theme, colorBlindMode)
																				: theme.colors.accent;
																	const hasExpandableDetail = Boolean(
																		inv.outputPreview ||
																		(inv.commandOrDetail && inv.commandOrDetail.length > 60) ||
																		inv.description
																	);
																	const inlineDetail =
																		inv.target || inv.commandOrDetail || inv.description || '';

																	return (
																		<li
																			key={inv.id}
																			className="rounded border text-2xs"
																			style={{
																				backgroundColor: theme.colors.bgSidebar,
																				borderColor:
																					inv.status === 'running'
																						? theme.colors.accent
																						: theme.colors.border,
																			}}
																		>
																			<button
																				type="button"
																				onClick={() =>
																					hasExpandableDetail && toggleToolExpanded(inv.id)
																				}
																				className={`w-full flex items-center gap-1.5 px-2 py-1 text-left ${
																					hasExpandableDetail ? 'cursor-pointer' : 'cursor-default'
																				}`}
																				style={{ color: theme.colors.textMain }}
																			>
																				{inv.status === 'failed' ? (
																					<AlertTriangle
																						className="w-3 h-3 shrink-0"
																						style={{ color: evColor }}
																						aria-hidden="true"
																					/>
																				) : inv.status === 'completed' ? (
																					<CheckCircle2
																						className="w-3 h-3 shrink-0"
																						style={{ color: evColor }}
																						aria-hidden="true"
																					/>
																				) : (
																					<Loader2
																						className={`w-3 h-3 shrink-0 ${paused ? '' : 'motion-safe:animate-spin'}`}
																						style={{ color: evColor }}
																						aria-hidden="true"
																					/>
																				)}
																				<span className="font-semibold shrink-0">{inv.verb}</span>
																				{inlineDetail && (
																					<>
																						{' '}
																						<span
																							className={`truncate flex-1 ${inv.targetIsCode ? 'font-mono' : ''}`}
																							style={{ color: theme.colors.textMain }}
																							title={inv.commandOrDetail ?? inlineDetail}
																						>
																							{inlineDetail}
																						</span>
																					</>
																				)}
																				<span
																					className="tabular-nums shrink-0"
																					style={{ color: theme.colors.textDim }}
																				>
																					{formatRelativeTime(inv.timestamp)}
																				</span>
																				{hasExpandableDetail &&
																					(isOpen ? (
																						<ChevronDown
																							className="w-3 h-3 shrink-0"
																							style={{ color: theme.colors.textDim }}
																						/>
																					) : (
																						<ChevronRight
																							className="w-3 h-3 shrink-0"
																							style={{ color: theme.colors.textDim }}
																						/>
																					))}
																			</button>

																			{isOpen && hasExpandableDetail && (
																				<div
																					className="px-2 pb-2 pt-1 border-t space-y-1 font-mono text-2xs"
																					style={{
																						borderColor: theme.colors.border,
																						color: theme.colors.textMain,
																					}}
																				>
																					{inv.description && (
																						<div
																							className="font-sans"
																							style={{ color: theme.colors.textDim }}
																						>
																							{inv.description}
																						</div>
																					)}
																					{inv.commandOrDetail && (
																						<pre
																							className="whitespace-pre-wrap break-all rounded px-1.5 py-1"
																							style={{ backgroundColor: theme.colors.bgMain }}
																						>
																							{inv.commandOrDetail}
																						</pre>
																					)}
																					{inv.outputPreview && (
																						<pre
																							className="whitespace-pre-wrap break-words rounded px-1.5 py-1 max-h-28 overflow-y-auto"
																							style={{
																								backgroundColor: theme.colors.bgMain,
																								color: theme.colors.textDim,
																							}}
																						>
																							{inv.outputPreview}
																						</pre>
																					)}
																				</div>
																			)}
																		</li>
																	);
																})}
															</ul>
														</div>
													)}

													{/* Live Reasoning or Latest Assistant Update (never raw tool names) */}
													{isTabBusy && latestReasoning ? (
														<div
															className="flex items-start gap-1.5 text-2xs rounded border px-2 py-1"
															style={{
																backgroundColor: theme.colors.bgSidebar,
																borderColor: theme.colors.border,
																color: theme.colors.textDim,
															}}
														>
															<Activity className="w-3 h-3 shrink-0 mt-0.5" aria-hidden="true" />
															<span className="break-words">{latestReasoning}</span>
														</div>
													) : latestAssistant ? (
														<div className="text-2xs" style={{ color: theme.colors.textDim }}>
															<span className="font-semibold">Latest response: </span>
															<span>{latestAssistant}</span>
														</div>
													) : null}

													{/* Queued items for this tab */}
													{queuedItems.length > 0 && (
														<div
															className="space-y-1"
															data-testid={`crew-live-tab-queue-${tab.id}`}
														>
															<div
																className="text-2xs font-semibold uppercase tracking-wide"
																style={{
																	color: getCrewSemanticTextColor('warning', theme, colorBlindMode),
																}}
															>
																Queued ({queuedItems.length})
															</div>
															<ul className="space-y-0.5">
																{queuedItems.slice(0, 3).map((qItem) => {
																	const label = qItem.command ?? qItem.text ?? 'Queued task';
																	return (
																		<li
																			key={qItem.id}
																			className="flex items-center gap-1.5 text-2xs"
																			style={{ color: theme.colors.textDim }}
																		>
																			<Clock className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
																			<span className="truncate">
																				{truncateAtWordBoundary(
																					sanitizeBoardDisplayText(label),
																					90
																				)}
																			</span>
																		</li>
																	);
																})}
																{queuedItems.length > 3 && (
																	<li
																		className="text-2xs italic pl-4"
																		style={{ color: theme.colors.textDim }}
																	>
																		+{queuedItems.length - 3} more queued
																	</li>
																)}
															</ul>
														</div>
													)}
												</div>
											</div>
										);
									})}
								</div>
							)}
						</div>

						{/* Linked Crew FlashMob Boards for this Session */}
						{matchingCrewTasks.length > 0 && (
							<div
								className="space-y-1.5 pt-1 border-t"
								style={{ borderColor: theme.colors.border }}
							>
								<div
									className="text-2xs font-semibold uppercase tracking-wide"
									style={{ color: theme.colors.textDim }}
								>
									Linked Crew FlashMob Boards ({matchingCrewTasks.length})
								</div>
								<div className="flex flex-wrap gap-1.5">
									{matchingCrewTasks.map((task) => (
										<button
											key={task.taskId}
											type="button"
											onClick={() => {
												onSelectCrewTask?.(task.taskId);
												if (workflowTabSlot !== undefined) {
													setCurrentSessionTab('workflow');
												}
											}}
											className="min-w-0 max-w-full inline-flex items-center gap-1.5 px-2 py-1 rounded border text-2xs font-medium"
											style={{
												backgroundColor: theme.colors.bgMain,
												borderColor: theme.colors.border,
												color: theme.colors.textMain,
											}}
										>
											<Layers className="w-3 h-3" style={{ color: theme.colors.accent }} />
											<span className="truncate">{sanitizeBoardDisplayText(task.title)}</span>
											<span className="tabular-nums" style={{ color: theme.colors.textDim }}>
												{task.progressPct}%
											</span>
										</button>
									))}
								</div>
							</div>
						)}
					</div>
				)}

				{/* Tab 3: Workflow, Faults & UML Gates */}
				{currentSessionTab === 'workflow' && workflowTabSlot !== undefined && (
					<div role="tabpanel" aria-label="Workflow and Gates" className="space-y-3">
						{matchedSessionTask ? (
							workflowTabSlot
						) : matchingCrewTasks.length > 0 ? (
							<div
								className="rounded-lg border p-4 text-xs"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
									color: theme.colors.textDim,
								}}
								data-testid="crew-live-session-syncing-workflow"
							>
								Loading linked workflow for{' '}
								<strong style={{ color: theme.colors.textMain }}>
									{sanitizeBoardDisplayText(matchingCrewTasks[0].title)}
								</strong>
								...
							</div>
						) : (
							<div
								className="rounded-lg border p-4 text-xs"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
									color: theme.colors.textDim,
								}}
								data-testid="crew-live-session-unlinked-workflow"
							>
								No linked Crew workflow board for this session yet. Start a Crew FlashMob in this
								session to inspect its gates and UML diagram here.
							</div>
						)}
					</div>
				)}

				{/* Tab 4: Board & Handoff Stream */}
				{currentSessionTab === 'board' && boardStreamTabSlot !== undefined && (
					<div role="tabpanel" aria-label="Board Stream" className="space-y-3">
						{matchedSessionTask ? (
							boardStreamTabSlot
						) : matchingCrewTasks.length > 0 ? (
							<div
								className="rounded-lg border p-4 text-xs"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
									color: theme.colors.textDim,
								}}
								data-testid="crew-live-session-syncing-board"
							>
								Loading board stream for{' '}
								<strong style={{ color: theme.colors.textMain }}>
									{sanitizeBoardDisplayText(matchingCrewTasks[0].title)}
								</strong>
								...
							</div>
						) : (
							<div
								className="rounded-lg border p-4 text-xs"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
									color: theme.colors.textDim,
								}}
								data-testid="crew-live-session-unlinked-board"
							>
								No linked Crew board stream for this session yet.
							</div>
						)}
					</div>
				)}
			</section>
		);
	}

	// =========================================================================
	// Level 1: Active Sessions Directory (Scales cleanly across many sessions)
	// =========================================================================
	return (
		<section
			aria-label="Active Maestro sessions"
			className="rounded-lg border p-3 space-y-2.5"
			style={{
				backgroundColor: theme.colors.bgSidebar,
				borderColor: theme.colors.border,
			}}
			data-testid="crew-live-sessions-panel"
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex flex-wrap items-center gap-2 text-xs">
					<Activity
						className="w-3.5 h-3.5"
						style={{ color: activeSessionCount > 0 ? theme.colors.accent : theme.colors.textDim }}
						aria-hidden="true"
					/>
					<span
						className="font-semibold uppercase tracking-wide"
						style={{ color: theme.colors.textMain }}
					>
						Active Sessions
					</span>
					<span
						className="text-2xs font-medium px-1.5 py-0.5 rounded border tabular-nums"
						style={{
							backgroundColor:
								activeSessionCount > 0 ? theme.colors.accentDim : theme.colors.bgMain,
							borderColor: activeSessionCount > 0 ? theme.colors.accent : theme.colors.border,
							color: activeSessionCount > 0 ? accentTextColor : theme.colors.textDim,
						}}
						data-testid="crew-live-sessions-count"
					>
						{activeSessionCount} running · {sessions.length} total
					</span>
					{totalBusyTabs > 0 && (
						<span className="text-2xs tabular-nums" style={{ color: theme.colors.textDim }}>
							{totalBusyTabs} active agent{totalBusyTabs === 1 ? '' : 's'}
						</span>
					)}
					{totalAutoRuns > 0 && (
						<span className="text-2xs tabular-nums" style={{ color: accentTextColor }}>
							{totalAutoRuns} Auto Run{totalAutoRuns === 1 ? '' : 's'}
						</span>
					)}
				</div>

				<div className="flex flex-wrap items-center gap-1.5">
					<div
						className="inline-flex items-center rounded border p-0.5"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: theme.colors.border,
						}}
						role="group"
						aria-label="Filter sessions by activity"
					>
						<button
							type="button"
							onClick={() => setFilterMode('all')}
							className="px-2 py-0.5 rounded text-2xs font-medium"
							style={{
								backgroundColor: filterMode === 'all' ? theme.colors.accentDim : 'transparent',
								color: filterMode === 'all' ? accentTextColor : theme.colors.textDim,
							}}
							data-testid="crew-live-sessions-filter-all"
						>
							All ({sessions.length})
						</button>
						<button
							type="button"
							onClick={() => setFilterMode('active')}
							className="px-2 py-0.5 rounded text-2xs font-medium"
							style={{
								backgroundColor: filterMode === 'active' ? theme.colors.accentDim : 'transparent',
								color: filterMode === 'active' ? accentTextColor : theme.colors.textDim,
							}}
							data-testid="crew-live-sessions-filter-active"
						>
							Active ({activeSessionCount})
						</button>
					</div>

					{(sessions.length > 3 || searchQuery.length > 0) && (
						<FilterInput
							theme={theme}
							value={searchQuery}
							onChange={setSearchQuery}
							placeholder="Filter sessions..."
							ariaLabel="Filter active sessions"
							width={180}
						/>
					)}
				</div>
			</div>

			{filteredSessions.length === 0 ? (
				<div
					className="rounded border px-3 py-2 text-xs flex items-center justify-between gap-2"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: theme.colors.border,
						color: theme.colors.textDim,
					}}
					data-testid="crew-live-sessions-empty"
				>
					<span>
						{filterMode === 'active'
							? 'No sessions are actively running right now. Switch to All to inspect idle sessions.'
							: 'No sessions match your filter.'}
					</span>
					{filterMode === 'active' && (
						<button
							type="button"
							onClick={() => setFilterMode('all')}
							className="text-2xs font-medium hover:underline shrink-0"
							style={{ color: accentTextColor }}
						>
							Show all sessions
						</button>
					)}
				</div>
			) : (
				<div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2">
					{filteredSessions.map(({ session, summary, matchingCrewTasks }) => {
						const displayName = sanitizeBoardDisplayText(session.name);
						const workspaceName =
							getBasename(session.cwd || session.projectRoot || '') || 'Workspace';
						const statusColor = getCrewSemanticColor(summary.tone, theme, colorBlindMode);
						const statusTextColor = getCrewSemanticTextColor(summary.tone, theme, colorBlindMode);
						const elapsedText = summary.isActive
							? formatElapsedDurationMs(summary.thinkingStartTime, nowMs)
							: null;

						return (
							<div
								key={session.id}
								role="button"
								tabIndex={0}
								onClick={() => handleDrillIntoSession(session.id, matchingCrewTasks)}
								onKeyDown={(e) => {
									if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
										e.preventDefault();
										handleDrillIntoSession(session.id, matchingCrewTasks);
									}
								}}
								className="group rounded-md border p-2.5 text-left space-y-1.5 cursor-pointer transition-colors"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: summary.isActive ? theme.colors.accent : theme.colors.border,
								}}
								data-testid={`crew-live-session-card-${session.id}`}
							>
								{/* Row 1: Session Name + Status */}
								<div className="flex items-start justify-between gap-2">
									<div className="min-w-0">
										<div className="flex items-center gap-1.5 min-w-0">
											{session.toolType === 'terminal' ? (
												<Terminal
													className="w-3.5 h-3.5 shrink-0"
													style={{ color: theme.colors.textDim }}
													aria-hidden="true"
												/>
											) : (
												<Bot
													className="w-3.5 h-3.5 shrink-0"
													style={{
														color: summary.isActive ? theme.colors.accent : theme.colors.textDim,
													}}
													aria-hidden="true"
												/>
											)}
											<span
												className="text-xs font-semibold truncate"
												style={{ color: theme.colors.textMain }}
											>
												{displayName}
											</span>
										</div>
										<div
											className="flex flex-wrap items-center gap-1 text-2xs mt-0.5"
											style={{ color: theme.colors.textDim }}
										>
											<span>{getAgentDisplayName(session.toolType)}</span>
											<span>·</span>
											<span className="truncate max-w-[130px]">{workspaceName}</span>
										</div>
									</div>

									<span
										className="inline-flex items-center gap-1 text-2xs font-medium px-1.5 py-0.5 rounded border shrink-0"
										style={{
											backgroundColor: theme.colors.bgSidebar,
											borderColor: statusColor,
											color: statusTextColor,
										}}
										data-testid={`crew-live-session-status-${session.id}`}
									>
										<CrewStatusIcon
											tone={summary.tone}
											spinning={summary.isActive && !paused}
											color={statusTextColor}
											className="w-2.5 h-2.5"
										/>
										<span>{summary.label}</span>
										{elapsedText && <span className="tabular-nums">· {elapsedText}</span>}
									</span>
								</div>

								{/* Row 2: Live what-it's-doing command / tool preview */}
								<div
									className="flex items-center gap-1 text-2xs truncate font-mono"
									style={{
										color: summary.isActive ? theme.colors.textMain : theme.colors.textDim,
									}}
									title={summary.activitySummary}
									data-testid={`crew-live-session-activity-${session.id}`}
								>
									<Wrench className="w-3 h-3 shrink-0" aria-hidden="true" />
									<span className="truncate">{summary.activitySummary}</span>
								</div>

								{/* Row 3: Operating Crew Personas operating on this session */}
								{summary.operatingPersonas.length > 0 && (
									<div
										className="flex flex-wrap items-center gap-1"
										data-testid={`crew-live-session-personas-${session.id}`}
									>
										{summary.operatingPersonas.slice(0, 4).map((op) => {
											const prof = rosterById.get(op.personaId.toLowerCase());
											return (
												<span
													key={op.personaId}
													className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-2xs font-medium"
													style={{
														backgroundColor: op.isWorking
															? theme.colors.accentDim
															: theme.colors.bgSidebar,
														borderColor: op.isWorking ? theme.colors.accent : theme.colors.border,
														color: theme.colors.textMain,
													}}
												>
													<CrewAvatar
														profile={{
															id: op.personaId,
															displayName: op.displayName,
															squad: op.squad,
															avatarDataUrl: prof?.avatarDataUrl ?? null,
														}}
														theme={theme}
														colorBlindMode={colorBlindMode}
														size={14}
													/>
													<span>{op.displayName}</span>
												</span>
											);
										})}
										{summary.operatingPersonas.length > 4 && (
											<span className="text-2xs" style={{ color: theme.colors.textDim }}>
												+{summary.operatingPersonas.length - 4}
											</span>
										)}
									</div>
								)}

								{/* Row 4: Tabs count, Crew badge, & Drill-down cue */}
								<div className="flex items-center justify-between gap-2 pt-0.5">
									<div className="flex flex-wrap items-center gap-1.5 text-2xs">
										<span className="tabular-nums" style={{ color: theme.colors.textDim }}>
											{summary.busyTabCount > 0
												? `${summary.busyTabCount} active / ${summary.totalTabCount} tab${summary.totalTabCount === 1 ? '' : 's'}`
												: `${summary.totalTabCount} tab${summary.totalTabCount === 1 ? '' : 's'}`}
										</span>
										{summary.crewBadge && (
											<span
												className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border font-medium"
												style={{
													backgroundColor: theme.colors.accentDim,
													borderColor: theme.colors.accent,
													color: accentTextColor,
												}}
											>
												<Sparkles className="w-2.5 h-2.5" aria-hidden="true" />
												{summary.crewBadge.label}
											</span>
										)}
										{matchingCrewTasks.length > 0 && (
											<span
												className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border"
												style={{
													backgroundColor: theme.colors.bgSidebar,
													borderColor: theme.colors.border,
													color: theme.colors.textDim,
												}}
											>
												<Layers className="w-2.5 h-2.5" aria-hidden="true" />
												{matchingCrewTasks.length} board{matchingCrewTasks.length === 1 ? '' : 's'}
											</span>
										)}
									</div>

									<div className="inline-flex items-center gap-1.5 shrink-0">
										<button
											type="button"
											onClick={(e) => {
												e.stopPropagation();
												handleJumpToSession(session.id);
											}}
											title="Jump directly to this Maestro session"
											aria-label={`Jump to ${displayName}`}
											className="p-0.5 rounded hover:underline text-2xs"
											style={{ color: theme.colors.textDim }}
										>
											<ExternalLink className="w-3 h-3" aria-hidden="true" />
										</button>
										<span
											className="inline-flex items-center gap-0.5 text-2xs font-medium"
											style={{ color: accentTextColor }}
										>
											Inspect
											<ChevronRight className="w-3 h-3" aria-hidden="true" />
										</span>
									</div>
								</div>
							</div>
						);
					})}
				</div>
			)}
		</section>
	);
}
