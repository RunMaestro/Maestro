/**
 * CrewSessionRosterTab - Default "Team Roster" tab inside a drilled-in Maestro session
 * (and reusable for the global Team Roster tab on Live Stage).
 *
 * Layout:
 * 1. Top: Scannable Team Roster grid showing team member names, alter-egos, avatars, and
 *    who is active (`Working`, `Verifying`, `Active`, `Recent`, `Standby`).
 * 2. Bottom: Clicking any member displays their transactions/actions (tool invocations,
 *    shell commands with expandable stdout, board handoffs/wire envelopes, live reasoning,
 *    queued items) and metadata (provider/model, tab, tokens, cost, VV, owned paths, rigor)
 *    directly below the roster view.
 *
 * Hard invariants:
 * - Zero hardcoded hex colors (strictly `theme.colors.*` + `getCrewSemanticColor`).
 * - Zero raw HTML injection (declarative React text nodes only).
 * - Zero em/en dashes (ASCII `-` only).
 */

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
	Activity,
	Bot,
	Clock,
	ExternalLink,
	MessageSquare,
	Sparkles,
	UserRound,
	Users,
	X,
} from 'lucide-react';
import type { AITab, QueuedItem, Session, Theme } from '../../types';
import type {
	CrewGraphModel,
	CrewGraphNode,
	CrewPersonaProfile,
	CrewSequenceStep,
	CrewTaskSession,
} from '../../../shared/crew/types';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import {
	formatCost,
	formatRelativeTime,
	formatTokensCompact,
	truncateAtWordBoundary,
} from '../../../shared/formatters';
import type { ThoughtBuffer } from '../../stores/thoughtStreamStore';
import { elevatedSurfaceStyle } from '../../utils/elevatedSurface';
import {
	CrewAvatar,
	CrewPersonaGlyph,
	CrewStatusIcon,
	getCrewPersonaTokens,
	getCrewSemanticColor,
	getCrewSemanticTextColor,
	getPersonaSubtitle,
	sanitizeBoardDisplayText,
} from './crewTheme';
import { transparentize } from '../../../shared/colorContrast';
import {
	detectSessionOperatingPersonas,
	detectTabOperatingPersonas,
	extractSessionPromptRuns,
	extractTabCrewBadge,
	extractTabCurrentTask,
	extractTabLatestAssistantSummary,
	extractTabLatestReasoning,
	extractTabToolInvocations,
	formatElapsedDurationMs,
	type DetectedOperatingPersona,
	type LiveToolInvocation,
	type SessionPromptRun,
} from './crewLiveActivity';
import {
	buildCrewChoreographyModel,
	isBoardHistorical,
	resolveMonitorRoleOwnerPersonaId,
	sliceChoreographyAtBeat,
	type CrewChoreographyModel,
} from './crewChoreography';
import { CrewChoreographyStage } from './CrewChoreographyStage';
import { CrewWorkDistributionBar } from './CrewWorkDistributionBar';
import { CrewTransactionsFeed } from './CrewTransactionsFeed';
import { useCrewStore } from '../../stores/crewStore';
import { useResolvedCrewWorkspaceHash } from '../../utils/crewWorkspaceHash';

export type RosterMemberStatusKind =
	| 'working'
	| 'verifying'
	| 'blocked'
	| 'error'
	| 'recent'
	| 'standby';

export interface SessionRosterMember {
	/** Unique stable selection ID (e.g. persona id, `node:<id>`, or `tab:<id>`). */
	id: string;
	kind: 'persona' | 'node' | 'tab';
	personaId: string | null;
	displayName: string;
	subtitle: string;
	squad: string;
	roleSummary: string;
	avatarDataUrl: string | null;
	isActive: boolean;
	statusKind: RosterMemberStatusKind;
	statusLabel: string;
	statusTooltip: string;
	statusTone: 'accent' | 'success' | 'warning' | 'error' | 'dim';
	/** Sort rank: lower appears first (active members ahead of recent ahead of standby). */
	rank: number;
	/** Start timestamp (ms) when actively working, for accurate live elapsed timer. */
	thinkingStartTime: number | null;
	/** Source metadata */
	detectionSource: DetectedOperatingPersona['source'] | null;
	rigorLevel: string | null;
	sessionId: string | null;
	sessionName: string | null;
	tabId: string | null;
	tabName: string | null;
	providerLabel: string | null;
	modelLabel: string | null;
	crewBadgeLabel: string | null;
	tokensTotal: number;
	costUsd: number | null;
	vvProduced: number | null;
	reviewRounds: number | null;
	maxReviewRounds: number | null;
	ownedPaths: string[];
	checksHandles: string[];
	currentTask: string | null;
	latestReasoning: string | null;
	latestAssistant: string | null;
	toolInvocations: LiveToolInvocation[];
	boardSteps: CrewSequenceStep[];
	queuedItems: QueuedItem[];
	profile: CrewPersonaProfile | null;
}

export interface CrewSessionRosterTabProps {
	theme: Theme;
	colorBlindMode: boolean;
	paused: boolean;
	nowMs: number;
	/** The focused Maestro session, or `null` when rendered on the global Stage Roster tab. */
	session: Session | null;
	/** All live sessions (used when `session` is `null` for global roster inspection). */
	allSessions?: readonly Session[];
	/** Live thought stream buffers keyed by sessionId. */
	thoughtBuffers: Record<string, ThoughtBuffer | undefined>;
	roster: readonly CrewPersonaProfile[];
	activeTask: CrewTaskSession | null;
	graph: CrewGraphModel | null;
	banterEnabled: boolean;
	activePokeBubble: {
		personaId: string;
		displayName: string;
		text: string;
		createdAtMs: number;
	} | null;
	onDismissPokeBubble?: () => void;
	onDeskPoke?: (profile: CrewPersonaProfile) => void;
	onOpenDossier?: (personaId: string) => void;
	onJumpToTab?: (sessionId: string, tabId?: string) => void;
	/** Optional visual choreography stage override (defaults to `CrewChoreographyStage`). */
	renderChoreographyStage?: (ctx: {
		model: CrewChoreographyModel;
		selectedParticipantId: string | null;
		hoveredParticipantId: string | null;
		hoveredBeatId: string | null;
		activeBeatId: string | null;
		activeBeatIndex: number | null;
		onSelectParticipant: (participantId: string | null) => void;
		onHoverParticipant: (participantId: string | null) => void;
		onHoverBeat: (beatId: string | null) => void;
		onSelectBeat: (beatId: string) => void;
		onActiveBeatIndexChange: (beatIndex: number | null) => void;
	}) => ReactNode;
}

function getInspectableTabsForRoster(session: Session): AITab[] {
	const result: AITab[] = [];
	const seen = new Set<string>();
	for (const tab of session.aiTabs ?? []) {
		if (tab.hidden && tab.state !== 'busy') continue;
		if (!seen.has(tab.id)) {
			seen.add(tab.id);
			result.push(tab);
		}
	}
	for (const orphan of session.orphanedThinkingTabs ?? []) {
		if (!seen.has(orphan.id)) {
			seen.add(orphan.id);
			result.push(orphan);
		}
	}
	return result;
}

function formatDetectionSource(source: DetectedOperatingPersona['source'] | null): string | null {
	switch (source) {
		case 'draft':
			return 'Drafted Squad';
		case 'skill_read':
			return 'Skill Loaded';
		case 'wire_envelope':
			return 'Wire Envelope';
		case 'subagent':
			return 'Subagent Role';
		case 'mention':
			return 'Prompt Mention';
		default:
			return null;
	}
}

function mapNodeStatus(node: CrewGraphNode): {
	isActive: boolean;
	statusKind: RosterMemberStatusKind;
	statusLabel: string;
	statusTooltip: string;
	statusTone: SessionRosterMember['statusTone'];
	rank: number;
} {
	switch (node.status) {
		case 'working':
		case 'dispatched':
			return {
				isActive: true,
				statusKind: 'working',
				statusLabel: 'Working',
				statusTooltip: 'Actively executing an assigned task slice',
				statusTone: 'accent',
				rank: 0,
			};
		case 'in_review':
			return {
				isActive: true,
				statusKind: 'verifying',
				statusLabel: 'Reviewing Work',
				statusTooltip: 'Actively reviewing output or running a verification gate',
				statusTone: 'accent',
				rank: 0,
			};
		case 'blocked':
		case 'changes_requested':
			return {
				isActive: true,
				statusKind: 'blocked',
				statusLabel: node.status === 'blocked' ? 'Blocked' : 'Revising',
				statusTooltip:
					node.status === 'blocked'
						? 'Waiting on a blocker or human decision'
						: 'Addressing feedback from a verification review round',
				statusTone: 'warning',
				rank: 1,
			};
		case 'failed':
			return {
				isActive: true,
				statusKind: 'error',
				statusLabel: 'Failed',
				statusTooltip: 'Encountered an error during execution',
				statusTone: 'error',
				rank: 1,
			};
		case 'verified':
			return {
				isActive: false,
				statusKind: 'recent',
				statusLabel: 'Done · Passed',
				statusTooltip: 'Assigned task slice finished and passed its verification gate',
				statusTone: 'success',
				rank: 2,
			};
		default:
			return {
				isActive: false,
				statusKind: 'standby',
				statusLabel: 'Queued',
				statusTooltip: 'Waiting for upstream dependencies before starting',
				statusTone: 'dim',
				rank: 3,
			};
	}
}

function collectBoardStepsForPersona(
	graph: CrewGraphModel | null,
	personaId: string | null,
	nodeId: string | null
): CrewSequenceStep[] {
	if (!graph || graph.sequenceSteps.length === 0) return [];
	const keys = new Set<string>();
	if (personaId) keys.add(personaId.toLowerCase());
	if (nodeId) keys.add(nodeId.toLowerCase());
	if (keys.size === 0) return [];
	return graph.sequenceSteps.filter((step) => {
		const from = step.fromNodeId.toLowerCase();
		const to = step.toNodeId.toLowerCase();
		for (const k of keys) {
			if (from === k || to === k || from.includes(k) || to.includes(k)) {
				return true;
			}
		}
		return false;
	});
}

/**
 * Pure builder combining live Maestro session telemetry, operating Crew personas,
 * linked FlashMob graph nodes, and hired standby Crew profiles into one unified,
 * active-first Team Roster list.
 */
export function buildSessionRosterMembers(args: {
	session: Session | null;
	allSessions?: readonly Session[];
	thoughtBuffers: Record<string, ThoughtBuffer | undefined>;
	roster: readonly CrewPersonaProfile[];
	activeTask: CrewTaskSession | null;
	graph: CrewGraphModel | null;
}): SessionRosterMember[] {
	const { session, allSessions, thoughtBuffers, roster, activeTask, graph } = args;
	const targetSessions: readonly Session[] = session ? [session] : (allSessions ?? []);
	const rosterById = new Map(roster.map((p) => [p.id.toLowerCase(), p]));
	const graphMatchesTask = Boolean(graph && (!activeTask || graph.taskId === activeTask.taskId));
	const effectiveGraph = graphMatchesTask ? graph : null;
	const graphOwnerSessionId =
		effectiveGraph && activeTask?.maestroSessionId ? activeTask.maestroSessionId : null;
	const linkedGraphSession = graphOwnerSessionId
		? (targetSessions.find((s) => s.id === graphOwnerSessionId) ?? null)
		: null;
	const graphNodesByPersona = new Map<string, CrewGraphNode>();
	for (const node of effectiveGraph?.nodes ?? []) {
		if (node.personaId) {
			graphNodesByPersona.set(node.personaId.toLowerCase(), node);
		}
	}

	const members = new Map<string, SessionRosterMember>();
	const coveredTabIds = new Set<string>();

	// 1. Live operating Crew personas detected across target session(s)
	for (const s of targetSessions) {
		const sessionOwnsGraph = Boolean(
			effectiveGraph && graphOwnerSessionId !== null && s.id === graphOwnerSessionId
		);
		const sessionGraph = sessionOwnsGraph ? effectiveGraph : null;
		const buffer = thoughtBuffers[s.id];
		const tabs = getInspectableTabsForRoster(s);
		const tabById = new Map(tabs.map((t) => [t.id, t]));
		const operating = detectSessionOperatingPersonas(s, buffer, roster);

		// Track how many distinct personas share each tab so shared-tab tools are never
		// falsely cloned onto every persona on the same tab.
		const personasPerTab = new Map<string, Set<string>>();
		for (const op of operating) {
			const resolvedTab = tabById.get(op.tabId) ?? tabs[0] ?? null;
			if (!resolvedTab) continue;
			const set = personasPerTab.get(resolvedTab.id) ?? new Set<string>();
			set.add(op.personaId.toLowerCase());
			personasPerTab.set(resolvedTab.id, set);
		}

		const tabToolsCache = new Map<string, LiveToolInvocation[]>();
		const getAttributedTabTools = (targetTab: AITab): LiveToolInvocation[] => {
			const cached = tabToolsCache.get(targetTab.id);
			if (cached) return cached;
			const computed = extractTabToolInvocations(targetTab, buffer, tabs.length, 60, {
				roster,
				graph: sessionGraph,
			});
			tabToolsCache.set(targetTab.id, computed);
			return computed;
		};

		for (const op of operating) {
			const key = op.personaId.toLowerCase();
			const tab = tabById.get(op.tabId) ?? tabs[0] ?? null;
			if (tab) coveredTabIds.add(`${s.id}:${tab.id}`);

			const profile = rosterById.get(key) ?? null;
			const node = sessionOwnsGraph ? (graphNodesByPersona.get(key) ?? null) : null;
			const isSoloOnTab = tab ? (personasPerTab.get(tab.id)?.size ?? 0) <= 1 : false;
			const toolInvocations = tab
				? getAttributedTabTools(tab)
						.filter((inv) => {
							if (inv.personaId) {
								return inv.personaId.toLowerCase() === key;
							}
							return isSoloOnTab;
						})
						.slice(-20)
				: [];
			const queuedItems = tab ? (s.executionQueue ?? []).filter((q) => q.tabId === tab.id) : [];
			const tabTokens = tab
				? (tab.usageStats?.inputTokens ?? 0) + (tab.usageStats?.outputTokens ?? 0)
				: 0;
			const tokensTotal = Math.max(tabTokens, node?.tokensTotal ?? 0);
			const isTabBusy = Boolean(op.isWorking || tab?.state === 'busy');
			const hasTabError = Boolean(tab?.agentError);
			const nodeVisual = node ? mapNodeStatus(node) : null;

			let statusKind: RosterMemberStatusKind = 'recent';
			let statusLabel = 'Recent';
			let statusTooltip = 'Ran earlier in this session and is currently idle';
			let statusTone: SessionRosterMember['statusTone'] = 'dim';
			let rank = 2;
			let isActive = false;

			if (isTabBusy) {
				isActive = true;
				statusKind = 'working';
				statusLabel = 'Working';
				statusTooltip = 'Actively executing a task right now';
				statusTone = 'accent';
				rank = 0;
			} else if (hasTabError) {
				isActive = true;
				statusKind = 'error';
				statusLabel = 'Error';
				statusTooltip = 'Encountered an error during execution';
				statusTone = 'error';
				rank = 1;
			} else if (nodeVisual && nodeVisual.isActive) {
				isActive = nodeVisual.isActive;
				statusKind = nodeVisual.statusKind;
				statusLabel = nodeVisual.statusLabel;
				statusTooltip = nodeVisual.statusTooltip;
				statusTone = nodeVisual.statusTone;
				rank = nodeVisual.rank;
			} else if (queuedItems.length > 0) {
				isActive = true;
				statusKind = 'working';
				statusLabel = `Queued (${queuedItems.length})`;
				statusTooltip = 'Has queued follow-up tasks waiting to execute';
				statusTone = 'warning';
				rank = 1;
			}

			const existing = members.get(key);
			if (
				existing &&
				existing.rank <= rank &&
				existing.toolInvocations.length >= toolInvocations.length
			) {
				continue;
			}

			const crewBadge = tab ? extractTabCrewBadge(tab) : null;
			const boardSteps = sessionGraph
				? collectBoardStepsForPersona(sessionGraph, op.personaId, node?.id ?? null)
				: [];

			members.set(key, {
				id: key,
				kind: 'persona',
				personaId: op.personaId,
				displayName: profile?.displayName ?? op.displayName,
				subtitle: profile ? getPersonaSubtitle(profile) : op.alterEgoName,
				squad: profile?.squad ?? op.squad,
				roleSummary:
					profile?.roleSummary ??
					node?.role ??
					`${op.squad} specialist operating in ${sanitizeBoardDisplayText(s.name)}`,
				avatarDataUrl: profile?.avatarDataUrl ?? null,
				isActive,
				statusKind,
				statusLabel,
				statusTooltip,
				statusTone,
				rank,
				thinkingStartTime: isTabBusy
					? (tab?.thinkingStartTime ?? s.thinkingStartTime ?? null)
					: null,
				detectionSource: op.source,
				rigorLevel: profile?.rigorLevel ?? null,
				sessionId: s.id,
				sessionName: sanitizeBoardDisplayText(s.name),
				tabId: tab?.id ?? null,
				tabName: tab ? sanitizeBoardDisplayText(tab.name || 'Main Agent') : null,
				providerLabel: getAgentDisplayName(tab?.turnProvider ?? s.toolType),
				modelLabel: tab?.turnModel ?? tab?.customModel ?? null,
				crewBadgeLabel: crewBadge?.label ?? null,
				tokensTotal,
				costUsd: node?.costUsd ?? null,
				vvProduced: node ? node.vvProduced : null,
				reviewRounds: node ? node.reviewRounds : null,
				maxReviewRounds: node ? node.maxReviewRounds : null,
				ownedPaths: node?.ownedPaths ?? [],
				checksHandles: node?.checksHandles ?? [],
				currentTask: tab ? extractTabCurrentTask(tab, 220) : null,
				latestReasoning: tab ? extractTabLatestReasoning(tab, buffer, tabs.length, 200) : null,
				latestAssistant: tab ? extractTabLatestAssistantSummary(tab, 220) : null,
				toolInvocations,
				boardSteps,
				queuedItems,
				profile,
			});
		}
	}

	// 2. FlashMob Graph Nodes (adds any worker/verifier/coordinator slices not yet mapped;
	// folds unbound `monitor` watchdog role onto a real team persona instead of a fake "MO" card)
	const monitorOwnerPersonaId = resolveMonitorRoleOwnerPersonaId(effectiveGraph, rosterById);
	const hasFlashMobTeam = Boolean(effectiveGraph && effectiveGraph.nodes.length > 0);
	let coordinatorMemberKey: string | null = null;

	for (const node of effectiveGraph?.nodes ?? []) {
		const rawPersonaKey = node.personaId?.toLowerCase() ?? null;
		const isUnboundMonitor = node.kind === 'monitor' && !rawPersonaKey;
		const personaKey =
			rawPersonaKey ??
			(isUnboundMonitor
				? monitorOwnerPersonaId
				: node.kind === 'coordinator'
					? 'headhoncho'
					: null);
		if (node.kind === 'coordinator' && personaKey) {
			coordinatorMemberKey = personaKey;
		}
		const existingMember = personaKey ? members.get(personaKey) : undefined;
		const existingOwnsGraph = Boolean(
			existingMember &&
			((graphOwnerSessionId !== null && existingMember.sessionId === graphOwnerSessionId) ||
				existingMember.sessionId === null)
		);
		if (personaKey && existingMember && existingOwnsGraph) {
			if (isUnboundMonitor) {
				if (!existingMember.subtitle.toLowerCase().includes('monitor')) {
					existingMember.subtitle = `${existingMember.subtitle} · Monitor`;
				}
				const extraSteps = collectBoardStepsForPersona(effectiveGraph, node.personaId, node.id);
				for (const st of extraSteps) {
					if (!existingMember.boardSteps.some((b) => b.stepIndex === st.stepIndex)) {
						existingMember.boardSteps.push(st);
					}
				}
			}
			continue;
		}
		// Keep graph contribution separate when a live session member exists for a different session
		// or when the graph has no matching session link.
		const id = personaKey && !existingMember ? personaKey : `node:${node.id}`;
		if (members.has(id)) continue;

		const profile = personaKey ? (rosterById.get(personaKey) ?? null) : null;
		const visual = mapNodeStatus(node);
		const boardSteps = collectBoardStepsForPersona(
			effectiveGraph,
			personaKey ?? node.personaId,
			node.id
		);
		const baseSubtitle = profile ? getPersonaSubtitle(profile) : node.role;

		members.set(id, {
			id,
			kind: personaKey ? 'persona' : 'node',
			personaId: personaKey,
			displayName: profile?.displayName ?? node.displayName,
			subtitle: isUnboundMonitor ? `${baseSubtitle} · Monitor` : baseSubtitle,
			squad: profile?.squad ?? node.kind,
			roleSummary: profile?.roleSummary ?? `${node.role} (Wave ${node.waveNumber})`,
			avatarDataUrl: profile?.avatarDataUrl ?? null,
			isActive: visual.isActive,
			statusKind: visual.statusKind,
			statusLabel: visual.statusLabel,
			statusTooltip: visual.statusTooltip,
			statusTone: visual.statusTone,
			rank: isUnboundMonitor ? Math.max(visual.rank, 2) : visual.rank,
			thinkingStartTime: null,
			detectionSource: null,
			rigorLevel: profile?.rigorLevel ?? null,
			sessionId: graphOwnerSessionId,
			sessionName: linkedGraphSession
				? sanitizeBoardDisplayText(linkedGraphSession.name)
				: (activeTask?.workspaceLabel ?? null),
			tabId: graphOwnerSessionId ? (activeTask?.maestroTabId ?? null) : null,
			tabName: null,
			providerLabel: linkedGraphSession ? getAgentDisplayName(linkedGraphSession.toolType) : null,
			modelLabel: null,
			crewBadgeLabel: null,
			tokensTotal: node.tokensTotal,
			costUsd: node.costUsd,
			vvProduced: node.vvProduced,
			reviewRounds: node.reviewRounds,
			maxReviewRounds: node.maxReviewRounds,
			ownedPaths: node.ownedPaths,
			checksHandles: node.checksHandles,
			currentTask: activeTask ? sanitizeBoardDisplayText(activeTask.title) : null,
			latestReasoning: null,
			latestAssistant: null,
			toolInvocations: [],
			boardSteps,
			queuedItems: [],
			profile,
		});
	}

	// 3. Live AI Tabs inside the focused session that have no detected Crew persona yet
	// Only materialize standalone `tab:<id>` roster cards when NO FlashMob team is active (solo mode).
	// During a FlashMob run, fold unattributed host-tab metadata onto the run Coordinator instead of
	// creating a fake character named after the chat tab (e.g. "Analyze Crew Flashmob").
	if (session) {
		const buffer = thoughtBuffers[session.id];
		const tabs = getInspectableTabsForRoster(session);
		const coordinatorMember =
			(coordinatorMemberKey ? members.get(coordinatorMemberKey) : null) ??
			members.get('headhoncho') ??
			null;
		tabs.forEach((tab, idx) => {
			const tabKey = `${session.id}:${tab.id}`;
			if (coveredTabIds.has(tabKey)) return;

			const tabPersonas = detectTabOperatingPersonas(session, tab, buffer, roster, tabs.length);
			if (tabPersonas.length > 0) return;

			const isTabBusy = tab.state === 'busy';
			const queuedItems = (session.executionQueue ?? []).filter((q) => q.tabId === tab.id);
			const toolInvocations = extractTabToolInvocations(tab, buffer, tabs.length, 20, {
				roster,
				graph,
			});
			const crewBadge = extractTabCrewBadge(tab);
			const tabName = sanitizeBoardDisplayText(
				tab.name || (idx === 0 ? 'Main Agent' : `Agent Tab ${idx + 1}`)
			);
			const providerLabel = getAgentDisplayName(tab.turnProvider ?? session.toolType);
			const modelLabel = tab.turnModel ?? tab.customModel ?? null;
			const tabTokens = (tab.usageStats?.inputTokens ?? 0) + (tab.usageStats?.outputTokens ?? 0);

			if (hasFlashMobTeam) {
				if (coordinatorMember) {
					if (!coordinatorMember.tabId) {
						coordinatorMember.tabId = tab.id;
						coordinatorMember.tabName = tabName;
					}
					if (!coordinatorMember.modelLabel && modelLabel) {
						coordinatorMember.modelLabel = modelLabel;
					}
					if (toolInvocations.length > 0) {
						coordinatorMember.toolInvocations = [
							...coordinatorMember.toolInvocations,
							...toolInvocations,
						].slice(0, 30);
					}
					if (queuedItems.length > 0) {
						coordinatorMember.queuedItems = [...coordinatorMember.queuedItems, ...queuedItems];
					}
				}
				return;
			}

			let statusKind: RosterMemberStatusKind = 'standby';
			let statusLabel = 'Idle';
			let statusTooltip = 'Session agent tab is open and idle';
			let statusTone: SessionRosterMember['statusTone'] = 'dim';
			let rank = 3;
			let isActive = false;

			if (isTabBusy) {
				isActive = true;
				statusKind = 'working';
				statusLabel = 'Working';
				statusTooltip = 'Actively executing a task right now';
				statusTone = 'accent';
				rank = 0;
			} else if (tab.agentError) {
				isActive = true;
				statusKind = 'error';
				statusLabel = 'Error';
				statusTooltip = 'Encountered an error during execution';
				statusTone = 'error';
				rank = 1;
			} else if (queuedItems.length > 0) {
				isActive = true;
				statusKind = 'working';
				statusLabel = `Queued (${queuedItems.length})`;
				statusTooltip = 'Has queued tasks waiting to execute';
				statusTone = 'warning';
				rank = 1;
			} else if (toolInvocations.length > 0 || extractTabCurrentTask(tab, 40)) {
				statusKind = 'recent';
				statusLabel = 'Recent';
				statusTooltip = 'Ran earlier in this session and is currently idle';
				statusTone = 'dim';
				rank = 2;
			}

			members.set(`tab:${tab.id}`, {
				id: `tab:${tab.id}`,
				kind: 'tab',
				personaId: null,
				displayName: tabName,
				subtitle: modelLabel
					? `${providerLabel} · ${sanitizeBoardDisplayText(modelLabel)}`
					: providerLabel,
				squad: crewBadge ? crewBadge.label : 'Session Agent',
				roleSummary: `Live ${providerLabel} agent tab in ${sanitizeBoardDisplayText(session.name)}`,
				avatarDataUrl: null,
				isActive,
				statusKind,
				statusLabel,
				statusTooltip,
				statusTone,
				rank,
				thinkingStartTime: isTabBusy
					? (tab.thinkingStartTime ?? session.thinkingStartTime ?? null)
					: null,
				detectionSource: null,
				rigorLevel: null,
				sessionId: session.id,
				sessionName: sanitizeBoardDisplayText(session.name),
				tabId: tab.id,
				tabName,
				providerLabel,
				modelLabel,
				crewBadgeLabel: crewBadge?.label ?? null,
				tokensTotal: tabTokens,
				costUsd: null,
				vvProduced: null,
				reviewRounds: null,
				maxReviewRounds: null,
				ownedPaths: [],
				checksHandles: [],
				currentTask: extractTabCurrentTask(tab, 220),
				latestReasoning: extractTabLatestReasoning(tab, buffer, tabs.length, 200),
				latestAssistant: extractTabLatestAssistantSummary(tab, 220),
				toolInvocations,
				boardSteps: [],
				queuedItems,
				profile: null,
			});
		});
	}

	// 4. Standby Hired Crew Personas (shows the rest of the team roster clearly marked Ready/Standby)
	const hiredProfiles = roster.filter(
		(p) =>
			p.hired ||
			p.engagementStatus === 'engaged' ||
			p.engagementStatus === 'verifying' ||
			p.engagementStatus === 'blocked'
	);
	const standbySource = hiredProfiles.length > 0 ? hiredProfiles : roster.slice(0, 6);
	for (const profile of standbySource) {
		const key = profile.id.toLowerCase();
		if (members.has(key)) continue;
		const engaged =
			profile.engagementStatus === 'engaged' ||
			profile.engagementStatus === 'verifying' ||
			profile.engagementStatus === 'blocked';
		members.set(key, {
			id: key,
			kind: 'persona',
			personaId: profile.id,
			displayName: profile.displayName,
			subtitle: getPersonaSubtitle(profile),
			squad: profile.squad,
			roleSummary: profile.roleSummary,
			avatarDataUrl: profile.avatarDataUrl ?? null,
			isActive: engaged,
			statusKind:
				profile.engagementStatus === 'verifying'
					? 'verifying'
					: profile.engagementStatus === 'blocked'
						? 'blocked'
						: engaged
							? 'working'
							: 'standby',
			statusLabel:
				profile.engagementStatus === 'verifying'
					? 'Reviewing Work'
					: profile.engagementStatus === 'blocked'
						? 'Blocked'
						: engaged
							? 'Working'
							: 'Available',
			statusTooltip:
				profile.engagementStatus === 'verifying'
					? 'Actively reviewing output or running a verification gate'
					: profile.engagementStatus === 'blocked'
						? 'Waiting on a blocker or human decision'
						: engaged
							? 'Actively executing a task right now'
							: 'On your Crew roster and ready, not currently running a task',
			statusTone: profile.engagementStatus === 'blocked' ? 'warning' : engaged ? 'accent' : 'dim',
			rank: engaged ? 1 : 4,
			thinkingStartTime: null,
			detectionSource: null,
			rigorLevel: profile.rigorLevel,
			sessionId: session?.id ?? activeTask?.maestroSessionId ?? null,
			sessionName: session ? sanitizeBoardDisplayText(session.name) : null,
			tabId: null,
			tabName: null,
			providerLabel: null,
			modelLabel: null,
			crewBadgeLabel: null,
			tokensTotal: 0,
			costUsd: null,
			vvProduced: null,
			reviewRounds: null,
			maxReviewRounds: null,
			ownedPaths: [],
			checksHandles: [],
			currentTask: null,
			latestReasoning: null,
			latestAssistant: null,
			toolInvocations: [],
			boardSteps: collectBoardStepsForPersona(graph, profile.id, null),
			queuedItems: [],
			profile,
		});
	}

	return Array.from(members.values()).sort((a, b) => {
		if (a.rank !== b.rank) return a.rank - b.rank;
		if (b.toolInvocations.length !== a.toolInvocations.length) {
			return b.toolInvocations.length - a.toolInvocations.length;
		}
		return a.displayName.localeCompare(b.displayName);
	});
}

export function CrewSessionRosterTab({
	theme,
	colorBlindMode,
	paused,
	nowMs,
	session,
	allSessions,
	thoughtBuffers,
	roster,
	activeTask,
	graph,
	banterEnabled,
	activePokeBubble,
	onDismissPokeBubble,
	onDeskPoke,
	onOpenDossier,
	onJumpToTab,
	renderChoreographyStage,
}: CrewSessionRosterTabProps) {
	// Resolve the drilled-in session's workspace hash locally without overwriting
	// Crew HQ's shared active-session workspaceHash in crewStore.
	useResolvedCrewWorkspaceHash({
		path: session?.cwd || session?.projectRoot || null,
		enabled: Boolean(session),
	});

	const [rosterFilter, setRosterFilter] = useState<'all' | 'active'>('all');
	/** `null` = unified `All Crew` view (default); non-null solos that member/persona (routed into CrewModal Escape ladder via crewStore). */
	const selectedMemberId = useCrewStore((s) => s.selectedSessionRosterMemberId);
	const setSelectedMemberId = useCrewStore((s) => s.setSelectedSessionRosterMemberId);
	const [hoveredParticipantId, setHoveredParticipantId] = useState<string | null>(null);
	const [hoveredBeatId, setHoveredBeatId] = useState<string | null>(null);
	const [beatSelection, setBeatSelection] = useState<{
		runKey: string;
		beatId: string | null;
		beatIndex: number | null;
	}>({
		runKey: 'none',
		beatId: null,
		beatIndex: null,
	});
	// 'auto' automatically follows any currently processing live prompt, falling back to
	// the FlashMob board (when idle) or latest completed prompt. Users can also pick any
	// previous prompt or FlashMob board run explicitly.
	const [selectedRunSource, setSelectedRunSource] = useState<string>('auto');

	const members = useMemo(
		() =>
			buildSessionRosterMembers({
				session,
				allSessions,
				thoughtBuffers,
				roster,
				activeTask,
				graph,
			}),
		[session, allSessions, thoughtBuffers, roster, activeTask, graph]
	);

	const promptRuns = useMemo(
		() =>
			extractSessionPromptRuns({
				session,
				allSessions,
				thoughtBuffers,
				roster,
				graph,
			}),
		[session, allSessions, thoughtBuffers, roster, graph]
	);

	const livePromptRun = useMemo(() => promptRuns.find((run) => run.isLive) ?? null, [promptRuns]);
	const hasBoardSteps = Boolean(graph && graph.sequenceSteps.length > 0);
	const boardIsHistorical = isBoardHistorical({
		graph,
		activeTask,
		session,
		livePromptRun,
	});
	const livePromptHasActivity = Boolean(
		livePromptRun &&
		(livePromptRun.hasUserPrompt ||
			livePromptRun.toolInvocations.length > 0 ||
			Boolean(livePromptRun.latestReasoning) ||
			Boolean(livePromptRun.latestAssistant))
	);
	const shouldAutoFocusLivePrompt = Boolean(
		livePromptRun && (!hasBoardSteps || (boardIsHistorical && livePromptHasActivity))
	);

	const activePromptRun: SessionPromptRun | null = useMemo(() => {
		if (selectedRunSource === 'board' && hasBoardSteps) return null;
		if (selectedRunSource === 'auto' || selectedRunSource === 'board') {
			if (shouldAutoFocusLivePrompt && livePromptRun) return livePromptRun;
			if (hasBoardSteps) return null;
			return promptRuns[0] ?? null;
		}
		const explicit = promptRuns.find((r) => r.id === selectedRunSource);
		if (explicit) return explicit;
		if (shouldAutoFocusLivePrompt && livePromptRun) return livePromptRun;
		if (hasBoardSteps) return null;
		return promptRuns[0] ?? null;
	}, [selectedRunSource, shouldAutoFocusLivePrompt, livePromptRun, hasBoardSteps, promptRuns]);

	const effectiveRunValue = activePromptRun
		? activePromptRun.id
		: hasBoardSteps
			? 'board'
			: (promptRuns[0]?.id ?? 'auto');

	const activeRunKey = activePromptRun?.id ?? (hasBoardSteps ? 'board' : 'none');
	const activeBeatId = beatSelection.runKey === activeRunKey ? beatSelection.beatId : null;
	const activeBeatIndex = beatSelection.runKey === activeRunKey ? beatSelection.beatIndex : null;

	const liveChoreographyNowMs = activePromptRun?.isLive ? nowMs : undefined;
	const choreographyModel = useMemo(
		() =>
			buildCrewChoreographyModel({
				session,
				allSessions,
				thoughtBuffers,
				roster,
				activeTask,
				graph,
				promptRun: activePromptRun,
				nowMs: liveChoreographyNowMs,
			}),
		[
			session,
			allSessions,
			thoughtBuffers,
			roster,
			activeTask,
			graph,
			activePromptRun,
			liveChoreographyNowMs,
		]
	);

	const displayModel = useMemo(
		() => sliceChoreographyAtBeat(choreographyModel, activeBeatIndex),
		[choreographyModel, activeBeatIndex]
	);

	const activeCount = useMemo(() => members.filter((m) => m.isActive).length, [members]);

	const visibleMembers = useMemo(() => {
		if (rosterFilter === 'active' && activeCount > 0) {
			return members.filter((m) => m.isActive);
		}
		return members;
	}, [members, rosterFilter, activeCount]);

	// Reset selection cleanly when switching sessions
	useEffect(() => {
		setSelectedMemberId(null);
		setHoveredParticipantId(null);
		setHoveredBeatId(null);
		setBeatSelection({ runKey: 'none', beatId: null, beatIndex: null });
		setSelectedRunSource('auto');
		setRosterFilter('all');
	}, [session?.id, setSelectedMemberId]);

	// Clear soloed roster member when this tab unmounts (e.g. switching Stage sub-tabs)
	// so hidden sub-tabs never intercept CrewModal's Escape ladder.
	useEffect(() => {
		return () => {
			useCrewStore.getState().setSelectedSessionRosterMemberId(null);
		};
	}, []);

	// Automatically fall back to 'auto' when explicit 'board' selection loses its board steps
	useEffect(() => {
		if (selectedRunSource === 'board' && !hasBoardSteps) {
			setSelectedRunSource('auto');
		}
	}, [selectedRunSource, hasBoardSteps]);

	// Reset beat scrubber and hover state whenever the active prompt/board run transitions
	useEffect(() => {
		setBeatSelection((prev) =>
			prev.runKey === activeRunKey && prev.beatId === null && prev.beatIndex === null
				? prev
				: { runKey: activeRunKey, beatId: null, beatIndex: null }
		);
		setHoveredBeatId(null);
	}, [activeRunKey]);

	// Clear persona filter back to All Crew if the filtered participant disappears
	useEffect(() => {
		if (!selectedMemberId) return;
		const existsInRoster = members.some((m) => m.id === selectedMemberId);
		const existsInShares = choreographyModel.workloadShares.some(
			(s) => s.participantId === selectedMemberId
		);
		if (!existsInRoster && !existsInShares) {
			setSelectedMemberId(null);
		}
	}, [members, choreographyModel.workloadShares, selectedMemberId, setSelectedMemberId]);

	const selectedMember = useMemo(
		() => (selectedMemberId ? (members.find((m) => m.id === selectedMemberId) ?? null) : null),
		[members, selectedMemberId]
	);

	const selectedParticipantLabel = useMemo(() => {
		if (!selectedMemberId) return null;
		if (selectedMember) return selectedMember.displayName;
		const share = choreographyModel.workloadShares.find(
			(s) => s.participantId === selectedMemberId
		);
		if (share) return share.displayName;
		const p = choreographyModel.allParticipants.find((item) => item.id === selectedMemberId);
		return p?.displayName ?? selectedMemberId;
	}, [selectedMemberId, selectedMember, choreographyModel]);

	const handleToggleMember = useCallback(
		(memberId: string) => {
			const current = useCrewStore.getState().selectedSessionRosterMemberId;
			setSelectedMemberId(current === memberId ? null : memberId);
		},
		[setSelectedMemberId]
	);

	const handleSelectBeat = useCallback(
		(beatId: string) => {
			setBeatSelection((prev) => ({
				runKey: activeRunKey,
				beatId,
				beatIndex: prev.runKey === activeRunKey ? prev.beatIndex : null,
			}));
		},
		[activeRunKey]
	);

	const handleActiveBeatIndexChange = useCallback(
		(beatIndex: number | null) => {
			setBeatSelection((prev) => ({
				runKey: activeRunKey,
				beatId: prev.runKey === activeRunKey ? prev.beatId : null,
				beatIndex,
			}));
		},
		[activeRunKey]
	);

	if (members.length === 0 && choreographyModel.beats.length === 0) {
		return (
			<div
				className="rounded-md border p-4 text-xs"
				style={{
					backgroundColor: theme.colors.bgMain,
					borderColor: theme.colors.border,
					color: theme.colors.textDim,
				}}
				data-testid="crew-session-roster-empty"
			>
				No team members or agent tabs detected yet. Send a task or start a Crew run to see active
				members here.
			</div>
		);
	}

	const selectedStatusColor = selectedMember
		? getCrewSemanticColor(selectedMember.statusTone, theme, colorBlindMode)
		: theme.colors.textDim;
	const selectedPersonaTokens = selectedMember
		? getCrewPersonaTokens(selectedMember.personaId ?? selectedMember.id, theme, colorBlindMode)
		: null;
	const selectedElapsed = selectedMember?.isActive
		? formatElapsedDurationMs(selectedMember.thinkingStartTime, nowMs)
		: null;
	const detectionLabel = selectedMember
		? formatDetectionSource(selectedMember.detectionSource)
		: null;

	return (
		<div className="space-y-3" data-testid="crew-session-roster-tab">
			{/* Top: Team Roster Grid (Names & Who is Active) */}
			{members.length > 0 && (
				<div className="space-y-2">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="flex flex-wrap items-center gap-2 text-2xs">
							<span
								className="font-semibold uppercase tracking-wide"
								style={{ color: theme.colors.textDim }}
							>
								Team Roster
							</span>
							<span
								className="px-1.5 py-0.5 rounded border tabular-nums font-medium"
								style={{
									backgroundColor: activeCount > 0 ? theme.colors.accentDim : theme.colors.bgMain,
									borderColor: activeCount > 0 ? theme.colors.accent : theme.colors.border,
									color:
										activeCount > 0
											? getCrewSemanticTextColor('accent', theme, colorBlindMode)
											: theme.colors.textDim,
								}}
								data-testid="crew-session-roster-summary"
							>
								{activeCount} active · {members.length} total
							</span>
							<button
								type="button"
								onClick={() => setSelectedMemberId(null)}
								aria-pressed={selectedMemberId === null}
								className="inline-flex items-center gap-1 px-2 py-0.5 rounded border font-medium cursor-pointer"
								style={{
									backgroundColor:
										selectedMemberId === null ? theme.colors.accentDim : theme.colors.bgMain,
									borderColor:
										selectedMemberId === null ? theme.colors.accent : theme.colors.border,
									color:
										selectedMemberId === null
											? getCrewSemanticTextColor('accent', theme, colorBlindMode)
											: theme.colors.textMain,
								}}
								data-testid="crew-roster-all-crew-btn"
							>
								<Users className="w-2.5 h-2.5" aria-hidden="true" />
								<span>All Crew</span>
							</button>
							<span style={{ color: theme.colors.textDim }}>
								{selectedMember
									? `Soloing ${selectedMember.displayName} (click again or press Esc for All Crew)`
									: 'Click any member to solo their feed & metadata'}
							</span>
						</div>

						{activeCount > 0 && activeCount < members.length && (
							<div
								className="inline-flex items-center rounded border p-0.5"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
								}}
								role="group"
								aria-label="Filter team roster"
							>
								<button
									type="button"
									onClick={() => setRosterFilter('all')}
									className="px-2 py-0.5 rounded text-2xs font-medium cursor-pointer"
									style={{
										backgroundColor:
											rosterFilter === 'all' ? theme.colors.accentDim : 'transparent',
										color:
											rosterFilter === 'all'
												? getCrewSemanticTextColor('accent', theme, colorBlindMode)
												: theme.colors.textDim,
									}}
									data-testid="crew-roster-filter-all"
								>
									All ({members.length})
								</button>
								<button
									type="button"
									onClick={() => setRosterFilter('active')}
									className="px-2 py-0.5 rounded text-2xs font-medium cursor-pointer"
									style={{
										backgroundColor:
											rosterFilter === 'active' ? theme.colors.accentDim : 'transparent',
										color:
											rosterFilter === 'active'
												? getCrewSemanticTextColor('accent', theme, colorBlindMode)
												: theme.colors.textDim,
									}}
									data-testid="crew-roster-filter-active"
								>
									Active ({activeCount})
								</button>
							</div>
						)}
					</div>

					<div
						className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-2"
						data-testid="crew-session-roster-grid"
					>
						{visibleMembers.map((member) => {
							const isSelected = selectedMemberId === member.id;
							const statusColor = getCrewSemanticColor(member.statusTone, theme, colorBlindMode);
							const personaTokens = getCrewPersonaTokens(
								member.personaId ?? member.id,
								theme,
								colorBlindMode
							);
							const elapsed = member.isActive
								? formatElapsedDurationMs(member.thinkingStartTime, nowMs)
								: null;
							const txCount = member.toolInvocations.length + member.boardSteps.length;

							const cardBorderColor = isSelected
								? personaTokens.border
								: member.isActive
									? statusColor
									: theme.colors.border;

							return (
								<button
									key={member.id}
									type="button"
									onClick={() => handleToggleMember(member.id)}
									onMouseEnter={() => setHoveredParticipantId(member.id)}
									onMouseLeave={() => setHoveredParticipantId(null)}
									aria-pressed={isSelected}
									className="rounded-md border p-2.5 text-left space-y-1.5 transition-colors cursor-pointer"
									style={{
										backgroundColor: isSelected
											? personaTokens.tint
											: member.isActive
												? theme.colors.bgMain
												: theme.colors.bgActivity,
										borderTopColor: cardBorderColor,
										borderRightColor: cardBorderColor,
										borderBottomColor: cardBorderColor,
										borderLeftWidth: 3,
										borderLeftColor: personaTokens.solid,
									}}
									data-testid={`crew-roster-member-${member.id}`}
								>
									<div className="flex items-start justify-between gap-2">
										<div className="flex items-center gap-2 min-w-0">
											{member.kind === 'tab' ? (
												<div
													className="w-7 h-7 rounded-full border flex items-center justify-center shrink-0"
													style={{
														backgroundColor: personaTokens.tint,
														borderColor: personaTokens.border,
													}}
												>
													<Bot
														className="w-3.5 h-3.5"
														style={{
															color: personaTokens.text,
														}}
														aria-hidden="true"
													/>
												</div>
											) : (
												<CrewAvatar
													profile={{
														id: member.personaId ?? member.id,
														displayName: member.displayName,
														squad: member.squad,
														avatarDataUrl: member.avatarDataUrl,
													}}
													theme={theme}
													colorBlindMode={colorBlindMode}
													size={28}
												/>
											)}
											<div className="min-w-0">
												<div
													className="text-xs font-semibold truncate flex items-center gap-1"
													style={{ color: theme.colors.textMain }}
												>
													{colorBlindMode && (
														<CrewPersonaGlyph
															kind={personaTokens.glyphKind}
															color={personaTokens.solid}
															size={9}
														/>
													)}
													<span className="truncate">{member.displayName}</span>
												</div>
												<div className="text-2xs truncate" style={{ color: theme.colors.textDim }}>
													{member.subtitle}
												</div>
											</div>
										</div>

										<span
											className="inline-flex items-center gap-1 text-2xs font-medium px-1.5 py-0.5 rounded border shrink-0"
											style={{
												backgroundColor: theme.colors.bgSidebar,
												borderColor: member.isActive ? statusColor : theme.colors.border,
												color: statusColor,
											}}
											title={member.statusTooltip}
											data-testid={`crew-roster-member-status-${member.id}`}
										>
											<CrewStatusIcon
												tone={member.statusTone}
												spinning={member.statusKind === 'working' && !paused}
												color={statusColor}
												className="w-2.5 h-2.5"
											/>
											<span>{member.statusLabel}</span>
											{elapsed && <span className="tabular-nums">· {elapsed}</span>}
										</span>
									</div>

									<div
										className="flex items-center justify-between gap-2 text-2xs"
										style={{ color: theme.colors.textDim }}
									>
										<span className="truncate">{member.squad}</span>
										<span className="tabular-nums shrink-0">
											{txCount > 0
												? `${txCount} action${txCount === 1 ? '' : 's'}`
												: member.reviewRounds !== null && member.maxReviewRounds !== null
													? `R${member.reviewRounds}/${member.maxReviewRounds}`
													: member.isActive
														? 'Active now'
														: 'No actions'}
										</span>
									</div>
								</button>
							);
						})}
					</div>
				</div>
			)}

			{/* Desk Poke bubble if active */}
			{activePokeBubble && (
				<div
					className="flex items-center justify-between gap-2 px-3 py-2 rounded-md text-xs"
					style={elevatedSurfaceStyle(theme)}
					role="status"
					data-testid="crew-poke-bubble"
				>
					<div className="min-w-0 flex items-center gap-2">
						<MessageSquare
							className="w-3.5 h-3.5 shrink-0"
							style={{ color: theme.colors.accent }}
							aria-hidden="true"
						/>
						<span className="font-semibold shrink-0" style={{ color: theme.colors.textMain }}>
							{activePokeBubble.displayName}:
						</span>
						<span style={{ color: theme.colors.textMain }}>
							{sanitizeBoardDisplayText(activePokeBubble.text)}
						</span>
					</div>
					{onDismissPokeBubble && (
						<button
							type="button"
							onClick={onDismissPokeBubble}
							aria-label="Dismiss desk poke"
							className="p-0.5 rounded shrink-0"
							style={{ color: theme.colors.textDim }}
						>
							<X className="w-3.5 h-3.5" aria-hidden="true" />
						</button>
					)}
				</div>
			)}

			{/* Live vs Previous Prompt / Run Switcher (auto-follows active live prompt while processing) */}
			{promptRuns.length > 0 && (
				<div
					className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border text-xs"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: activePromptRun?.isLive ? theme.colors.accent : theme.colors.border,
					}}
					data-testid="crew-stage-prompt-bar"
				>
					<div className="flex items-center gap-2 min-w-0">
						{activePromptRun?.isLive ? (
							<span
								className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-2xs font-semibold uppercase tracking-wide shrink-0"
								style={{
									backgroundColor: theme.colors.accentDim,
									color: getCrewSemanticTextColor('accent', theme, colorBlindMode, [
										theme.colors.bgMain,
										theme.colors.bgSidebar,
										transparentize(theme.colors.accent, theme.colors.bgMain, 0.18),
									]),
								}}
								data-testid="crew-stage-live-prompt-badge"
							>
								<span
									className={`w-1.5 h-1.5 rounded-full ${paused ? '' : 'motion-safe:animate-pulse'}`}
									style={{ backgroundColor: theme.colors.accent }}
									aria-hidden="true"
								/>
								Live Prompt
							</span>
						) : activePromptRun ? (
							<span
								className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-2xs font-semibold uppercase tracking-wide shrink-0"
								style={{
									backgroundColor: theme.colors.bgActivity,
									color: theme.colors.textDim,
								}}
								data-testid="crew-stage-previous-prompt-badge"
							>
								<Clock className="w-2.5 h-2.5" aria-hidden="true" />
								Previous Prompt #{activePromptRun.turnIndex}
							</span>
						) : (
							<span
								className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-2xs font-semibold uppercase tracking-wide shrink-0"
								style={{
									backgroundColor: theme.colors.bgActivity,
									color: theme.colors.textDim,
								}}
							>
								FlashMob Run
							</span>
						)}
						<span className="text-2xs truncate" style={{ color: theme.colors.textDim }}>
							{activePromptRun
								? `${activePromptRun.isLive ? 'Processing now' : activePromptRun.startedAtMs > 0 ? formatRelativeTime(activePromptRun.startedAtMs) : 'Completed'} · ${activePromptRun.toolInvocations.length} tool action${activePromptRun.toolInvocations.length === 1 ? '' : 's'}`
								: `${graph?.sequenceSteps.length ?? 0} board steps`}
						</span>
					</div>

					<div className="flex items-center gap-1.5 min-w-0">
						{livePromptRun && activePromptRun?.id !== livePromptRun.id && (
							<button
								type="button"
								onClick={() => {
									setSelectedRunSource(shouldAutoFocusLivePrompt ? 'auto' : livePromptRun.id);
									setBeatSelection({ runKey: activeRunKey, beatId: null, beatIndex: null });
								}}
								className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs font-semibold shrink-0 cursor-pointer"
								style={{
									backgroundColor: theme.colors.accentDim,
									borderColor: theme.colors.accent,
									color: getCrewSemanticTextColor('accent', theme, colorBlindMode, [
										theme.colors.bgMain,
										theme.colors.bgSidebar,
										transparentize(theme.colors.accent, theme.colors.bgMain, 0.18),
									]),
								}}
								data-testid="crew-stage-watch-live-btn"
							>
								<Activity className="w-3 h-3" aria-hidden="true" />
								Watch Live
							</button>
						)}
						<label className="sr-only" htmlFor="crew-stage-prompt-select">
							Select live or previous prompt run
						</label>
						<select
							id="crew-stage-prompt-select"
							value={effectiveRunValue}
							onChange={(e) => {
								const nextVal = e.target.value;
								setSelectedRunSource(
									livePromptRun && nextVal === livePromptRun.id && shouldAutoFocusLivePrompt
										? 'auto'
										: nextVal
								);
								setBeatSelection({ runKey: activeRunKey, beatId: null, beatIndex: null });
							}}
							aria-label="Select live or previous prompt run"
							className="max-w-[300px] px-2 py-1 rounded border text-2xs truncate"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							data-testid="crew-stage-prompt-selector"
						>
							{promptRuns.map((run) => {
								const prefix = run.isLive ? 'LIVE: ' : `Prompt #${run.turnIndex}: `;
								const suffix = run.isLive
									? ' (processing)'
									: run.startedAtMs > 0
										? ` (${formatRelativeTime(run.startedAtMs)})`
										: '';
								return (
									<option key={run.id} value={run.id}>
										{`${prefix}${run.shortLabel}${suffix}`}
									</option>
								);
							})}
							{hasBoardSteps && (
								<option value="board">
									{`FlashMob Board: ${sanitizeBoardDisplayText(activeTask?.title || graph?.taskId || 'Board Run')} (${graph?.sequenceSteps.length ?? 0} posts)`}
								</option>
							)}
						</select>
					</div>
				</div>
			)}

			{/* Interactive 4-Way Visual Choreography Stage */}
			<div data-testid="crew-choreography-stage-slot">
				{renderChoreographyStage ? (
					renderChoreographyStage({
						model: displayModel,
						selectedParticipantId: selectedMemberId,
						hoveredParticipantId,
						hoveredBeatId,
						activeBeatId,
						activeBeatIndex,
						onSelectParticipant: setSelectedMemberId,
						onHoverParticipant: setHoveredParticipantId,
						onHoverBeat: setHoveredBeatId,
						onSelectBeat: handleSelectBeat,
						onActiveBeatIndexChange: handleActiveBeatIndexChange,
					})
				) : (
					<CrewChoreographyStage
						key={activeRunKey}
						theme={theme}
						colorBlindMode={colorBlindMode}
						paused={paused}
						model={choreographyModel}
						selectedParticipantId={selectedMemberId}
						hoveredParticipantId={hoveredParticipantId}
						hoveredBeatId={hoveredBeatId}
						activeBeatId={activeBeatId}
						activeBeatIndex={activeBeatIndex}
						onActiveBeatIndexChange={handleActiveBeatIndexChange}
						onSelectParticipant={setSelectedMemberId}
						onHoverParticipant={setHoveredParticipantId}
						onHoverBeat={setHoveredBeatId}
						onSelectBeat={handleSelectBeat}
					/>
				)}
			</div>

			{/* Interactive Stacked Workload Distribution Strip */}
			<CrewWorkDistributionBar
				theme={theme}
				colorBlindMode={colorBlindMode}
				shares={displayModel.workloadShares}
				hasTokenOrVvMetrics={displayModel.hasTokenOrVvMetrics}
				totalActionCount={displayModel.totalActionCount}
				totalTokens={displayModel.totalTokens}
				totalVvProduced={displayModel.totalVvProduced}
				selectedParticipantId={selectedMemberId}
				hoveredParticipantId={hoveredParticipantId}
				onSelectParticipant={setSelectedMemberId}
				onHoverParticipant={setHoveredParticipantId}
			/>

			{/* Bottom: Selected Member Metadata Card (when filtered) + Unified Color-Coded Transactions Feed */}
			<section
				aria-label={
					selectedMember
						? `Agent details and transactions for ${selectedMember.displayName}`
						: 'All Crew transactions and actions'
				}
				className="rounded-lg border p-3 space-y-3"
				style={{
					backgroundColor: theme.colors.bgMain,
					borderTopColor:
						selectedMember && selectedMember.isActive
							? (selectedPersonaTokens?.border ?? theme.colors.accent)
							: theme.colors.border,
					borderRightColor:
						selectedMember && selectedMember.isActive
							? (selectedPersonaTokens?.border ?? theme.colors.accent)
							: theme.colors.border,
					borderBottomColor:
						selectedMember && selectedMember.isActive
							? (selectedPersonaTokens?.border ?? theme.colors.accent)
							: theme.colors.border,
					borderLeftWidth: selectedMember ? 3 : 1,
					borderLeftColor: selectedMember
						? (selectedPersonaTokens?.solid ?? theme.colors.accent)
						: theme.colors.border,
				}}
				data-testid="crew-session-roster-inspector"
			>
				{!selectedMember &&
					choreographyModel.mode !== 'empty' &&
					choreographyModel.missionTitle && (
						<div
							className="rounded border px-2.5 py-1.5 text-xs space-y-0.5"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: theme.colors.border,
							}}
							data-testid="crew-roster-all-crew-mission"
						>
							<div
								className="text-2xs font-semibold uppercase tracking-wide"
								style={{ color: theme.colors.textDim }}
							>
								Active Mission
							</div>
							<div className="break-words font-medium" style={{ color: theme.colors.textMain }}>
								{choreographyModel.missionTitle}
							</div>
						</div>
					)}

				{selectedMember && (
					<div className="space-y-3 pb-3 border-b" style={{ borderColor: theme.colors.border }}>
						{/* Member Header + Quick Actions */}
						<div className="flex flex-wrap items-start justify-between gap-2">
							<div className="flex items-start gap-2.5 min-w-0">
								{selectedMember.kind === 'tab' ? (
									<div
										className="w-9 h-9 rounded-full border flex items-center justify-center shrink-0"
										style={{
											backgroundColor: selectedPersonaTokens?.tint ?? theme.colors.bgSidebar,
											borderColor: selectedPersonaTokens?.border ?? theme.colors.border,
										}}
									>
										<Bot
											className="w-4 h-4"
											style={{
												color: selectedPersonaTokens?.text ?? theme.colors.textDim,
											}}
											aria-hidden="true"
										/>
									</div>
								) : (
									<CrewAvatar
										profile={{
											id: selectedMember.personaId ?? selectedMember.id,
											displayName: selectedMember.displayName,
											squad: selectedMember.squad,
											avatarDataUrl: selectedMember.avatarDataUrl,
										}}
										theme={theme}
										colorBlindMode={colorBlindMode}
										size={36}
									/>
								)}

								<div className="min-w-0 space-y-0.5">
									<div className="flex flex-wrap items-center gap-1.5">
										<h3
											className="text-sm font-semibold truncate"
											style={{ color: theme.colors.textMain }}
											data-testid="crew-roster-inspector-name"
										>
											{selectedMember.displayName}
										</h3>
										<span className="text-xs truncate" style={{ color: theme.colors.textDim }}>
											({selectedMember.subtitle})
										</span>
										<span
											className="inline-flex items-center gap-1 text-2xs font-semibold px-1.5 py-0.5 rounded border"
											style={{
												backgroundColor: theme.colors.bgSidebar,
												borderColor: selectedMember.isActive
													? selectedStatusColor
													: theme.colors.border,
												color: selectedStatusColor,
											}}
										>
											<CrewStatusIcon
												tone={selectedMember.statusTone}
												spinning={selectedMember.statusKind === 'working' && !paused}
												color={selectedStatusColor}
												className="w-2.5 h-2.5"
											/>
											<span>{selectedMember.statusLabel}</span>
											{selectedElapsed && <span className="tabular-nums">· {selectedElapsed}</span>}
										</span>
									</div>
									<p className="text-xs" style={{ color: theme.colors.textDim }}>
										{selectedMember.roleSummary}
									</p>
								</div>
							</div>

							<div
								className="flex flex-wrap items-center gap-1.5 shrink-0"
								data-testid="crew-roster-inspector-quick-actions"
							>
								{selectedMember.profile && onDeskPoke && banterEnabled && (
									<button
										type="button"
										onClick={() => onDeskPoke(selectedMember.profile!)}
										title={`Poke ${selectedMember.displayName} at their desk`}
										className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs font-medium cursor-pointer"
										style={{
											backgroundColor: theme.colors.bgActivity,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}}
										data-testid="crew-roster-inspector-poke-btn"
									>
										<MessageSquare className="w-3 h-3" aria-hidden="true" />
										Poke
									</button>
								)}
								{selectedMember.personaId && onOpenDossier && (
									<button
										type="button"
										onClick={() => onOpenDossier(selectedMember.personaId!)}
										title={`Open ${selectedMember.displayName} Dossier`}
										className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs font-medium cursor-pointer"
										style={{
											backgroundColor: theme.colors.bgActivity,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}}
										data-testid="crew-roster-inspector-dossier-btn"
									>
										<UserRound className="w-3 h-3" aria-hidden="true" />
										Dossier
									</button>
								)}
								{selectedMember.sessionId && onJumpToTab && (
									<button
										type="button"
										onClick={() =>
											onJumpToTab(selectedMember.sessionId!, selectedMember.tabId ?? undefined)
										}
										title={
											selectedMember.tabId
												? `Open ${selectedMember.displayName}'s active tab`
												: `Jump to ${selectedMember.displayName}'s session`
										}
										className="inline-flex items-center gap-1 px-2.5 py-1 rounded text-2xs font-medium cursor-pointer"
										style={{
											backgroundColor: theme.colors.accent,
											color: theme.colors.accentForeground,
										}}
										data-testid="crew-roster-inspector-open-tab-btn"
									>
										<ExternalLink className="w-3 h-3" aria-hidden="true" />
										{selectedMember.tabId ? 'Open Tab' : 'Jump to Session'}
									</button>
								)}
							</div>
						</div>

						{/* Metadata Strip (only non-empty real facts) */}
						<div
							className="flex flex-wrap items-center gap-2 text-2xs"
							data-testid="crew-roster-inspector-metadata"
						>
							<span
								className="px-2 py-1 rounded border"
								style={{
									backgroundColor: theme.colors.bgSidebar,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
							>
								<span style={{ color: theme.colors.textDim }}>Squad: </span>
								{selectedMember.squad}
							</span>
							{selectedMember.providerLabel && (
								<span
									className="px-2 py-1 rounded border"
									style={{
										backgroundColor: theme.colors.bgSidebar,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
								>
									<span style={{ color: theme.colors.textDim }}>Provider: </span>
									{selectedMember.providerLabel}
									{selectedMember.modelLabel
										? ` · ${sanitizeBoardDisplayText(selectedMember.modelLabel)}`
										: ''}
								</span>
							)}
							{selectedMember.tabName && (
								<span
									className="px-2 py-1 rounded border"
									style={{
										backgroundColor: theme.colors.bgSidebar,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
								>
									<span style={{ color: theme.colors.textDim }}>Tab: </span>
									{selectedMember.tabName}
								</span>
							)}
							{detectionLabel && (
								<span
									className="inline-flex items-center gap-1 px-2 py-1 rounded border"
									style={{
										backgroundColor: theme.colors.bgSidebar,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
								>
									<Sparkles
										className="w-2.5 h-2.5"
										style={{ color: theme.colors.accent }}
										aria-hidden="true"
									/>
									{detectionLabel}
								</span>
							)}
							{selectedMember.rigorLevel && (
								<span
									className="px-2 py-1 rounded border"
									style={{
										backgroundColor: theme.colors.bgSidebar,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
								>
									<span style={{ color: theme.colors.textDim }}>Rigor: </span>
									{selectedMember.rigorLevel}
								</span>
							)}
							{selectedMember.tokensTotal > 0 && (
								<span
									className="px-2 py-1 rounded border tabular-nums font-mono"
									style={{
										backgroundColor: theme.colors.bgSidebar,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
								>
									{formatTokensCompact(selectedMember.tokensTotal)} tok
								</span>
							)}
							{selectedMember.costUsd !== null && (
								<span
									className="px-2 py-1 rounded border tabular-nums font-mono"
									style={{
										backgroundColor: theme.colors.bgSidebar,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
								>
									{formatCost(selectedMember.costUsd)}
								</span>
							)}
							{selectedMember.vvProduced !== null && selectedMember.vvProduced > 0 && (
								<span
									className="px-2 py-1 rounded border tabular-nums font-medium"
									style={{
										backgroundColor: theme.colors.bgSidebar,
										borderColor: theme.colors.border,
										color: getCrewSemanticTextColor('success', theme, colorBlindMode),
									}}
								>
									+{selectedMember.vvProduced} VV
								</span>
							)}
							{selectedMember.reviewRounds !== null && selectedMember.maxReviewRounds !== null && (
								<span
									className="px-2 py-1 rounded border tabular-nums"
									style={{
										backgroundColor: theme.colors.bgSidebar,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
								>
									Review R{selectedMember.reviewRounds}/{selectedMember.maxReviewRounds}
								</span>
							)}
							{selectedMember.crewBadgeLabel && (
								<span
									className="inline-flex items-center gap-1 px-2 py-1 rounded border font-medium"
									style={{
										backgroundColor: theme.colors.accentDim,
										borderColor: theme.colors.accent,
										color: getCrewSemanticTextColor('accent', theme, colorBlindMode, [
											theme.colors.bgMain,
											theme.colors.bgSidebar,
											transparentize(theme.colors.accent, theme.colors.bgMain, 0.18),
										]),
									}}
								>
									<Sparkles className="w-2.5 h-2.5" aria-hidden="true" />
									{selectedMember.crewBadgeLabel}
								</span>
							)}
						</div>

						{/* Owned Paths / Verifies Handles */}
						{(selectedMember.ownedPaths.length > 0 || selectedMember.checksHandles.length > 0) && (
							<div className="flex flex-wrap items-center gap-1.5 text-2xs">
								{selectedMember.ownedPaths.length > 0 && (
									<>
										<span className="font-semibold" style={{ color: theme.colors.textDim }}>
											Owned paths:
										</span>
										{selectedMember.ownedPaths.map((p) => (
											<span
												key={p}
												className="font-mono px-1.5 py-0.5 rounded border"
												style={{
													backgroundColor: theme.colors.bgSidebar,
													borderColor: theme.colors.border,
													color: theme.colors.textMain,
												}}
											>
												{sanitizeBoardDisplayText(p)}
											</span>
										))}
									</>
								)}
								{selectedMember.checksHandles.length > 0 && (
									<>
										<span className="font-semibold" style={{ color: theme.colors.textDim }}>
											Verifies:
										</span>
										<span style={{ color: theme.colors.textMain }}>
											{selectedMember.checksHandles.join(', ')}
										</span>
									</>
								)}
							</div>
						)}

						{/* Current / Latest Task */}
						{selectedMember.currentTask && (
							<div
								className="rounded border px-2.5 py-1.5 text-xs space-y-0.5"
								style={{
									backgroundColor: theme.colors.bgSidebar,
									borderColor: theme.colors.border,
								}}
							>
								<div
									className="text-2xs font-semibold uppercase tracking-wide"
									style={{ color: theme.colors.textDim }}
								>
									{selectedMember.isActive ? 'Current Task' : 'Latest Task'}
								</div>
								<div className="break-words" style={{ color: theme.colors.textMain }}>
									{selectedMember.currentTask}
								</div>
							</div>
						)}

						{/* Live Reasoning / Latest Response */}
						{selectedMember.isActive && selectedMember.latestReasoning ? (
							<div
								className="flex items-start gap-1.5 text-2xs rounded border px-2.5 py-1.5"
								style={{
									backgroundColor: theme.colors.bgSidebar,
									borderColor: theme.colors.border,
									color: theme.colors.textDim,
								}}
							>
								<Activity className="w-3 h-3 shrink-0 mt-0.5" aria-hidden="true" />
								<span className="break-words">{selectedMember.latestReasoning}</span>
							</div>
						) : selectedMember.latestAssistant ? (
							<div
								className="rounded border px-2.5 py-1.5 text-2xs"
								style={{
									backgroundColor: theme.colors.bgSidebar,
									borderColor: theme.colors.border,
									color: theme.colors.textDim,
								}}
							>
								<span className="font-semibold" style={{ color: theme.colors.textMain }}>
									Latest response:{' '}
								</span>
								<span>{selectedMember.latestAssistant}</span>
							</div>
						) : null}

						{/* Queued Tasks for this Member */}
						{selectedMember.queuedItems.length > 0 && (
							<div className="space-y-1">
								<div
									className="text-2xs font-semibold uppercase tracking-wide"
									style={{
										color: getCrewSemanticTextColor('warning', theme, colorBlindMode),
									}}
								>
									Queued ({selectedMember.queuedItems.length})
								</div>
								<ul className="space-y-0.5">
									{selectedMember.queuedItems.slice(0, 4).map((qItem) => {
										const label = qItem.command ?? qItem.text ?? 'Queued task';
										return (
											<li
												key={qItem.id}
												className="flex items-center gap-1.5 text-2xs"
												style={{ color: theme.colors.textDim }}
											>
												<Clock className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
												<span className="truncate">
													{truncateAtWordBoundary(sanitizeBoardDisplayText(label), 100)}
												</span>
											</li>
										);
									})}
								</ul>
								{selectedMember.queuedItems.length > 4 && (
									<div className="text-2xs" style={{ color: theme.colors.textDim }}>
										+{selectedMember.queuedItems.length - 4} more queued
									</div>
								)}
							</div>
						)}
					</div>
				)}

				{/* Unified Color-Coded Transactions & Actions Feed (All Crew default or filtered) */}
				<CrewTransactionsFeed
					theme={theme}
					colorBlindMode={colorBlindMode}
					paused={paused}
					beats={displayModel.beats}
					participants={displayModel.allParticipants}
					selectedParticipantId={selectedMemberId}
					selectedParticipantLabel={selectedParticipantLabel}
					onClearParticipantFilter={() => setSelectedMemberId(null)}
					hoveredBeatId={hoveredBeatId}
					activeBeatId={activeBeatId}
					hoveredParticipantId={hoveredParticipantId}
					onHoverBeat={setHoveredBeatId}
					onSelectBeat={handleSelectBeat}
				/>
			</section>
		</div>
	);
}
