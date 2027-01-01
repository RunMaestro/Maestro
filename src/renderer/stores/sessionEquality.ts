import type { AITab, PeerAccess, PeerAgent, Session } from '../types';
import { PEER_GRANT_FIELDS } from '../../shared/peerAgents';

// Parked token streaming does not change chrome. Compare the identity and
// remembered selections so updates still reach provider-aware consumers.
function providerTabSettingsEqual(
	a: AITab['providerSessions'],
	b: AITab['providerSessions']
): boolean {
	if (a === b) return true;
	const providers = Object.keys(a ?? {}) as Array<keyof NonNullable<AITab['providerSessions']>>;
	if (providers.length !== Object.keys(b ?? {}).length) return false;
	return providers.every((provider) => {
		const x = a?.[provider];
		const y = b?.[provider];
		return (
			x === y ||
			(!!x &&
				!!y &&
				x.agentSessionId === y.agentSessionId &&
				x.customModel === y.customModel &&
				x.customEffort === y.customEffort &&
				x.runOn === y.runOn)
		);
	});
}
import { isUntouchedThread } from '../utils/studioThreads';

// Fields on Session that the sidebar (SessionList, useSessionCategories) actually
// reads to render. Streaming-heavy fields (aiLogs, shellLogs, workLog, usageStats,
// contextUsage, currentCycleBytes, currentCycleTokens, fileTree, etc.) are
// excluded so that log streaming does not bust the equality check and force a
// sidebar re-render every 200 ms batched flush.
function aiTabEqual(a: AITab, b: AITab): boolean {
	if (a === b) return true;
	return (
		a.id === b.id &&
		a.name === b.name &&
		a.state === b.state &&
		a.starred === b.starred &&
		a.hasUnread === b.hasUnread &&
		a.readOnlyMode === b.readOnlyMode &&
		a.agentSessionId === b.agentSessionId &&
		a.tabProvider === b.tabProvider &&
		a.turnProvider === b.turnProvider &&
		a.pendingTranslation === b.pendingTranslation &&
		providerTabSettingsEqual(a.providerSessions, b.providerSessions)
	);
}

/**
 * Whether two records draw the same mode pill (`AgentModePill`: LOCAL, REMOTE, or HOSTED, and the
 * SSH connection mark). A Move to Host, a Move Back, or `maestro-cli lift` / `unlift` changes only
 * these fields, so a surface that skips re-renders on unrelated changes must still compare them.
 */
function modeFieldsEqual(
	a: Pick<Session, 'liftedTo' | 'sshRemoteId' | 'sessionSshRemoteConfig' | 'sshConnectionFailed'>,
	b: Pick<Session, 'liftedTo' | 'sshRemoteId' | 'sessionSshRemoteConfig' | 'sshConnectionFailed'>
): boolean {
	const pa = a.liftedTo;
	const pb = b.liftedTo;
	return (
		pa?.peer === pb?.peer &&
		pa?.agentId === pb?.agentId &&
		pa?.stationRemoteId === pb?.stationRemoteId &&
		pa?.hostRemoteId === pb?.hostRemoteId &&
		a.sshRemoteId === b.sshRemoteId &&
		a.sessionSshRemoteConfig?.enabled === b.sessionSshRemoteConfig?.enabled &&
		a.sessionSshRemoteConfig?.remoteId === b.sessionSshRemoteConfig?.remoteId &&
		a.sshConnectionFailed === b.sshConnectionFailed
	);
}

/**
 * Equality function for `useStoreWithEqualityFn(useSessionStore, s => s.sessions, ...)`.
 *
 * Returns true when the two arrays are sidebar-equivalent - i.e. nothing the
 * left-bar / categorization layer cares about has changed. This lets the
 * batched session-update flush rebuild the array reference every 200 ms without
 * forcing the sidebar tree to re-render unless a user-visible field actually
 * changed (name, state, bookmark, group membership, worktree expansion, AI tab
 * busy/unread state, etc.).
 */
export function sidebarSessionEquality(a: Session[], b: Session[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;

	for (let i = 0; i < a.length; i++) {
		const x = a[i];
		const y = b[i];
		if (x === y) continue;

		if (
			x.id !== y.id ||
			x.name !== y.name ||
			x.sessionKind !== y.sessionKind ||
			x.archivedAt !== y.archivedAt ||
			x.cwd !== y.cwd ||
			x.projectRoot !== y.projectRoot ||
			x.state !== y.state ||
			x.toolType !== y.toolType ||
			x.bookmarked !== y.bookmarked ||
			x.groupId !== y.groupId ||
			x.parentSessionId !== y.parentSessionId ||
			x.worktreesExpanded !== y.worktreesExpanded ||
			x.worktreeBranch !== y.worktreeBranch ||
			x.isGitRepo !== y.isGitRepo ||
			x.isLive !== y.isLive ||
			x.inputMode !== y.inputMode ||
			x.activeTabId !== y.activeTabId ||
			// Typing in, or attaching to, an empty Studio thread brings its row back.
			isUntouchedThread(x) !== isUntouchedThread(y) ||
			!modeFieldsEqual(x, y)
		) {
			return false;
		}

		const ax = x.aiTabs;
		const bx = y.aiTabs;
		if (ax !== bx) {
			if (!ax || !bx) return false;
			if (ax.length !== bx.length) return false;
			for (let j = 0; j < ax.length; j++) {
				if (!aiTabEqual(ax[j], bx[j])) return false;
			}
		}
	}

	return true;
}

/**
 * Fields useGitStatusPolling reads for poll cwd / SSH / isGitRepo gating.
 * Ignores logs, tokens, and other streaming-heavy fields.
 */
export function gitPollSessionEquality(a: Session[], b: Session[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;

	for (let i = 0; i < a.length; i++) {
		const x = a[i];
		const y = b[i];
		if (x === y) continue;

		if (
			x.id !== y.id ||
			x.isGitRepo !== y.isGitRepo ||
			x.inputMode !== y.inputMode ||
			x.cwd !== y.cwd ||
			x.shellCwd !== y.shellCwd ||
			x.sshRemoteId !== y.sshRemoteId ||
			x.sessionSshRemoteConfig?.remoteId !== y.sessionSshRemoteConfig?.remoteId
		) {
			return false;
		}
	}

	return true;
}

/**
 * Fields GroupChat @mention autocomplete needs (id, name, toolType, groupId).
 */
export function mentionSessionEquality(a: Session[], b: Session[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;

	for (let i = 0; i < a.length; i++) {
		const x = a[i];
		const y = b[i];
		if (x === y) continue;

		if (
			x.id !== y.id ||
			x.name !== y.name ||
			x.toolType !== y.toolType ||
			x.groupId !== y.groupId
		) {
			return false;
		}
	}

	return true;
}

/**
 * Fields that need a live id → projectRoot map (e.g. GroupChat participant paths).
 * Ignores logs, tokens, and other streaming-heavy fields. Unlike
 * `sidebarSessionEquality`, this *does* compare `projectRoot`.
 */
export function projectRootSessionEquality(a: Session[], b: Session[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;

	for (let i = 0; i < a.length; i++) {
		const x = a[i];
		const y = b[i];
		if (x === y) continue;

		if (x.id !== y.id || x.projectRoot !== y.projectRoot) {
			return false;
		}
	}

	return true;
}

/**
 * Compact signature of session id + projectRoot for Cue auto-discovery.
 * Changes only when agents are added/removed or their project root moves.
 */
export function selectCueDiscoverySignature(state: { sessions: Session[] }): string {
	return state.sessions.map((s) => `${s.id}\0${s.projectRoot ?? ''}`).join('\n');
}

/**
 * AI-tab fields needed for App shell chrome when a host still holds a chrome Session.
 * Deliberately omits `logs` / thinking chunks so streaming does not bust equality.
 * Also omits tab `state` / `isGeneratingName` / session `state` - those belong to
 * paint leaves (MainPanel / SessionList sidebar equality), not MaestroConsoleInner.
 */
function aiTabChromeEqual(a: AITab, b: AITab): boolean {
	if (a === b) return true;
	return (
		a.id === b.id &&
		a.name === b.name &&
		a.starred === b.starred &&
		a.hasUnread === b.hasUnread &&
		a.readOnlyMode === b.readOnlyMode &&
		a.saveToHistory === b.saveToHistory &&
		a.showThinking === b.showThinking &&
		a.enterToSend === b.enterToSend &&
		a.agentSessionId === b.agentSessionId &&
		a.tabProvider === b.tabProvider &&
		a.pendingTranslation === b.pendingTranslation &&
		providerTabSettingsEqual(a.providerSessions, b.providerSessions) &&
		a.autoSendOnActivate === b.autoSendOnActivate &&
		a.customModel === b.customModel &&
		a.customEffort === b.customEffort &&
		a.runOn === b.runOn &&
		a.turnProvider === b.turnProvider &&
		a.cyberAccessProgram === b.cyberAccessProgram &&
		!!a.pendingMergedContext === !!b.pendingMergedContext &&
		a.pendingProviderHandoff?.toProvider === b.pendingProviderHandoff?.toProvider &&
		a.agentError?.timestamp === b.agentError?.timestamp &&
		a.agentError?.message === b.agentError?.message
	);
}

/**
 * Equality for the active agent when held by MaestroConsoleInner / remaining App shell.
 *
 * Returns true when nothing the shell needs for layout, title bar, or modal flags has
 * changed. Streaming fields (logs, tokens, contextUsage, fileTree, workLog, etc.) and
 * busy/thinking chrome (`state`, tab `state`, `isGeneratingName`) are ignored so
 * send/reply and log flushes do not re-render the whole console. Tab-strip busy /
 * naming spinners live in MainPanel (full session) and the Left Bar (sidebar equality).
 *
 * Invariant: any consumer of this chrome-gated slice must not read fields absent
 * from this comparator (or those fields go silently stale). Paint/data leaves that
 * need omitted fields (MainPanel logs, useFileTreeManagement.fileTree, summarize
 * eligibility via contextUsage/logs) must self-subscribe with their own selector
 * or read getState() at event time - same pattern as MainPanel.
 */
export function activeSessionChromeEquality(a: Session | null, b: Session | null): boolean {
	if (a === b) return true;
	if (!a || !b) return false;

	if (
		a.id !== b.id ||
		a.name !== b.name ||
		a.sessionKind !== b.sessionKind ||
		a.remoteBrowserTunnel !== b.remoteBrowserTunnel ||
		a.archivedAt !== b.archivedAt ||
		a.groupId !== b.groupId ||
		a.toolType !== b.toolType ||
		a.inputMode !== b.inputMode ||
		a.cwd !== b.cwd ||
		a.shellCwd !== b.shellCwd ||
		a.parentSessionId !== b.parentSessionId ||
		a.isGitRepo !== b.isGitRepo ||
		a.isPianola !== b.isPianola ||
		a.isQuickChat !== b.isQuickChat ||
		a.activeTabId !== b.activeTabId ||
		a.activeFileTabId !== b.activeFileTabId ||
		a.activeBrowserTabId !== b.activeBrowserTabId ||
		a.activeSketchTabId !== b.activeSketchTabId ||
		a.activeTerminalTabId !== b.activeTerminalTabId ||
		a.activeGroupId !== b.activeGroupId ||
		a.autoRunFolderPath !== b.autoRunFolderPath ||
		a.autoRunSelectedFile !== b.autoRunSelectedFile ||
		a.fileExplorerExpanded !== b.fileExplorerExpanded ||
		a.customModel !== b.customModel ||
		a.customEffort !== b.customEffort ||
		a.cyberAccessProgram !== b.cyberAccessProgram ||
		a.projectRoot !== b.projectRoot ||
		a.fileTreeRoot !== b.fileTreeRoot ||
		a.additionalDirectories !== b.additionalDirectories ||
		a.fullPath !== b.fullPath ||
		!modeFieldsEqual(a, b)
	) {
		return false;
	}

	const aiA = a.aiTabs;
	const aiB = b.aiTabs;
	if (aiA !== aiB) {
		if (!aiA || !aiB || aiA.length !== aiB.length) return false;
		for (let i = 0; i < aiA.length; i++) {
			if (!aiTabChromeEqual(aiA[i], aiB[i])) return false;
		}
	}

	if (a.filePreviewTabs !== b.filePreviewTabs) {
		const fa = a.filePreviewTabs;
		const fb = b.filePreviewTabs;
		if (!fa || !fb || fa.length !== fb.length) return false;
		for (let i = 0; i < fa.length; i++) {
			const x = fa[i];
			const y = fb[i];
			if (
				x.id !== y.id ||
				x.name !== y.name ||
				x.path !== y.path ||
				x.editMode !== y.editMode ||
				x.navigationIndex !== y.navigationIndex ||
				(x.navigationHistory?.length ?? 0) !== (y.navigationHistory?.length ?? 0)
			) {
				return false;
			}
		}
	}

	if (a.browserTabs !== b.browserTabs) {
		const ba = a.browserTabs;
		const bb = b.browserTabs;
		if ((ba?.length ?? 0) !== (bb?.length ?? 0)) return false;
		if (ba && bb) {
			for (let i = 0; i < ba.length; i++) {
				if (
					ba[i].id !== bb[i].id ||
					ba[i].title !== bb[i].title ||
					ba[i].url !== bb[i].url ||
					ba[i].customTitle !== bb[i].customTitle
				) {
					return false;
				}
			}
		}
	}

	if (a.sketchTabs !== b.sketchTabs) {
		const sa = a.sketchTabs;
		const sb = b.sketchTabs;
		if ((sa?.length ?? 0) !== (sb?.length ?? 0)) return false;
		if (sa && sb) {
			for (let i = 0; i < sa.length; i++) {
				if (sa[i].id !== sb[i].id || sa[i].name !== sb[i].name) return false;
			}
		}
	}

	if (a.terminalTabs !== b.terminalTabs) {
		const ta = a.terminalTabs;
		const tb = b.terminalTabs;
		if ((ta?.length ?? 0) !== (tb?.length ?? 0)) return false;
		if (ta && tb) {
			for (let i = 0; i < ta.length; i++) {
				if (ta[i].id !== tb[i].id || ta[i].name !== tb[i].name) return false;
			}
		}
	}

	if (a.unifiedTabOrder !== b.unifiedTabOrder) {
		const ua = a.unifiedTabOrder;
		const ub = b.unifiedTabOrder;
		if ((ua?.length ?? 0) !== (ub?.length ?? 0)) return false;
		if (ua && ub) {
			for (let i = 0; i < ua.length; i++) {
				if (ua[i].type !== ub[i].type || ua[i].id !== ub[i].id) return false;
			}
		}
	}

	if (a.tabGroups !== b.tabGroups) {
		const ga = a.tabGroups;
		const gb = b.tabGroups;
		if ((ga?.length ?? 0) !== (gb?.length ?? 0)) return false;
		if (ga && gb) {
			for (let i = 0; i < ga.length; i++) {
				if (ga[i].id !== gb[i].id || ga[i].name !== gb[i].name) return false;
			}
		}
	}

	if (a.agentCommandsScope !== b.agentCommandsScope) return false;
	if (a.agentCommands !== b.agentCommands) {
		const ca = a.agentCommands;
		const cb = b.agentCommands;
		if ((ca?.length ?? 0) !== (cb?.length ?? 0)) return false;
		if (ca && cb) {
			for (let i = 0; i < ca.length; i++) {
				if (ca[i].command !== cb[i].command || ca[i].description !== cb[i].description) {
					return false;
				}
			}
		}
	}

	return true;
}

function peerAccessEqual(a: PeerAccess | undefined, b: PeerAccess | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return a.read === b.read && a.write === b.write;
}

function peerAgentsEqual(a: PeerAgent[] | undefined, b: PeerAgent[] | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const x = a[i];
		const y = b[i];
		if (x === y) continue;
		if (x.sessionId !== y.sessionId || x.description !== y.description || !peerAccessEqual(x, y)) {
			return false;
		}
	}
	return true;
}

/**
 * Fields the Delegation Graph is built from: exactly what `PeerRosterInput`
 * (`shared/peerAgents.ts`) reads. Ignores logs, tokens, and other
 * streaming-heavy fields, so a fleet that is busy talking does not rebuild the
 * graph. The peer rows are compared by value: a store reload hands back equal
 * rows in new arrays, and that must not read as an edit.
 */
export function delegationRosterEquality(a: Session[], b: Session[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;

	for (let i = 0; i < a.length; i++) {
		const x = a[i];
		const y = b[i];
		if (x === y) continue;

		if (
			x.id !== y.id ||
			x.name !== y.name ||
			x.groupId !== y.groupId ||
			x.parentSessionId !== y.parentSessionId ||
			x.peerDescription !== y.peerDescription ||
			PEER_GRANT_FIELDS.some((field) => !peerAccessEqual(x[field], y[field])) ||
			!peerAgentsEqual(x.peerAgents, y.peerAgents)
		) {
			return false;
		}
	}

	return true;
}

/**
 * Equality for the active session subscribed by `RightPanel` (and its children:
 * `FileExplorerPanel`, `HistoryPanel`, `AutoRun`, `AutoRunExpandedModal`).
 *
 * Explicitly excludes streaming-heavy and unrelated fields (`aiTabs`, `aiLogs`,
 * `shellLogs`, `usageStats`, `contextUsage`, `currentCycleBytes`,
 * `currentCycleTokens`, `executionQueue`, `fileExplorerScrollPos`, etc.) so
 * agent output streaming and file-tree scroll commits never re-render the
 * right panel subtree.
 */
export function rightPanelSessionEquality(a: Session | null, b: Session | null): boolean {
	if (a === b) return true;
	if (!a || !b) return false;

	if (
		a.id !== b.id ||
		a.name !== b.name ||
		a.state !== b.state ||
		a.cwd !== b.cwd ||
		a.projectRoot !== b.projectRoot ||
		a.toolType !== b.toolType ||
		a.fileTreeRoot !== b.fileTreeRoot ||
		a.additionalDirectories !== b.additionalDirectories ||
		a.fileTree !== b.fileTree ||
		a.fileTreeLoading !== b.fileTreeLoading ||
		a.fileTreeLoadingProgress !== b.fileTreeLoadingProgress ||
		a.fileTreeLoadStopped !== b.fileTreeLoadStopped ||
		a.fileTreeError !== b.fileTreeError ||
		a.fileTreeRetryAt !== b.fileTreeRetryAt ||
		a.fileTreeStats !== b.fileTreeStats ||
		a.fileTreeTruncated !== b.fileTreeTruncated ||
		a.fileTreeLoadedCap !== b.fileTreeLoadedCap ||
		a.fileTreeMaestroTruncatedCap !== b.fileTreeMaestroTruncatedCap ||
		a.fileTreeAutoRefreshInterval !== b.fileTreeAutoRefreshInterval ||
		a.fileExplorerExpanded !== b.fileExplorerExpanded ||
		a.changedFiles !== b.changedFiles ||
		a.activeFileTabId !== b.activeFileTabId ||
		a.autoRunFolderPath !== b.autoRunFolderPath ||
		a.autoRunSelectedFile !== b.autoRunSelectedFile ||
		a.autoRunContent !== b.autoRunContent ||
		a.autoRunContentVersion !== b.autoRunContentVersion ||
		a.autoRunMode !== b.autoRunMode ||
		a.autoRunCursorPosition !== b.autoRunCursorPosition ||
		a.autoRunEditScrollPos !== b.autoRunEditScrollPos ||
		a.autoRunPreviewScrollPos !== b.autoRunPreviewScrollPos ||
		a.sessionSshRemoteConfig?.syncHistory !== b.sessionSshRemoteConfig?.syncHistory ||
		a.sessionSshRemoteConfig?.shareHistoryToProjectDir !==
			b.sessionSshRemoteConfig?.shareHistoryToProjectDir ||
		a.sessionSshRemoteConfig?.workingDirOverride !== b.sessionSshRemoteConfig?.workingDirOverride ||
		!modeFieldsEqual(a, b)
	) {
		return false;
	}

	// FileTreeRow only reads the active file preview tab's path for selection highlight.
	if (a.activeFileTabId) {
		const activePathA = a.filePreviewTabs?.find((t) => t.id === a.activeFileTabId)?.path;
		const activePathB = b.filePreviewTabs?.find((t) => t.id === b.activeFileTabId)?.path;
		if (activePathA !== activePathB) return false;
	}

	return true;
}

function mainPanelAiTabEqual(a: AITab, b: AITab): boolean {
	if (a === b) return true;
	return (
		a.id === b.id &&
		a.agentSessionId === b.agentSessionId &&
		a.name === b.name &&
		a.starred === b.starred &&
		a.pinnedMessages === b.pinnedMessages &&
		a.agentError?.timestamp === b.agentError?.timestamp &&
		a.agentError?.message === b.agentError?.message &&
		Boolean(a.inputValue?.trim()) === Boolean(b.inputValue?.trim()) &&
		a.commandMode === b.commandMode &&
		a.stagedImages === b.stagedImages &&
		a.stagedDesignPicks === b.stagedDesignPicks &&
		a.state === b.state &&
		a.readOnlyMode === b.readOnlyMode &&
		a.permissionMode === b.permissionMode &&
		a.saveToHistory === b.saveToHistory &&
		a.showThinking === b.showThinking &&
		a.enterToSend === b.enterToSend &&
		a.tabProvider === b.tabProvider &&
		a.turnProvider === b.turnProvider &&
		a.pendingTranslation === b.pendingTranslation &&
		providerTabSettingsEqual(a.providerSessions, b.providerSessions) &&
		a.customModel === b.customModel &&
		a.customEffort === b.customEffort &&
		a.runOn === b.runOn &&
		a.cyberAccessProgram === b.cyberAccessProgram &&
		a.lastReportedModel === b.lastReportedModel &&
		a.awaitingSessionId === b.awaitingSessionId &&
		a.thinkingStartTime === b.thinkingStartTime &&
		a.hasUnread === b.hasUnread &&
		a.pendingMergedContext === b.pendingMergedContext &&
		a.pendingProviderHandoff?.toProvider === b.pendingProviderHandoff?.toProvider &&
		a.pendingProviderHandoff?.fromProvider === b.pendingProviderHandoff?.fromProvider &&
		a.autoSendOnActivate === b.autoSendOnActivate &&
		a.wizardState === b.wizardState &&
		a.isGeneratingName === b.isGeneratingName &&
		a.hidden === b.hidden &&
		a.parkedTranscript === b.parkedTranscript &&
		a.origin === b.origin &&
		a.pendingHostTab === b.pendingHostTab &&
		a.relayConversation === b.relayConversation
	);
}

/**
 * Equality for the active session subscribed by `MainPanel` (Header, TabBar,
 * InputArea, MainPanelContent, TiledLayout, OMP status bars).
 *
 * Explicitly excludes per-chunk streaming, usage/context ticks, and background
 * churn (`aiLogs`, `shellLogs`, `tab.logs`, `tab.scrollTop`, `tab.isAtBottom`,
 * `tab.usageStats`, `usageStats`, `contextUsage`, `workLog`,
 * `currentCycleBytes`, `currentCycleTokens`, `activeTimeMs`, `fileTree*`,
 * `fileExplorer*`, `changedFiles`, `autoRun*`, raw `tab.inputValue` text, etc.)
 * so streaming stdout, thinking chunks, 300ms draft flushes, and token/cost
 * ticks re-render ONLY their narrow leaf subscribers (`TerminalOutput`,
 * `MainPanelHeader`, `LiveContextWarningSash`) while `MainPanel` chrome does
 * 0 renders.
 */
export function mainPanelChromeEquality(a: Session | null, b: Session | null): boolean {
	if (a === b) return true;
	if (!a || !b) return false;

	if (
		a.id !== b.id ||
		a.name !== b.name ||
		a.sessionKind !== b.sessionKind ||
		a.remoteBrowserTunnel !== b.remoteBrowserTunnel ||
		a.archivedAt !== b.archivedAt ||
		a.deferredContent !== b.deferredContent ||
		a.groupId !== b.groupId ||
		a.toolType !== b.toolType ||
		a.state !== b.state ||
		a.cwd !== b.cwd ||
		a.fullPath !== b.fullPath ||
		a.projectRoot !== b.projectRoot ||
		a.shellCwd !== b.shellCwd ||
		a.remoteCwd !== b.remoteCwd ||
		a.additionalDirectories !== b.additionalDirectories ||
		a.inputMode !== b.inputMode ||
		a.isLive !== b.isLive ||
		a.isGitRepo !== b.isGitRepo ||
		a.parentSessionId !== b.parentSessionId ||
		a.worktreeBranch !== b.worktreeBranch ||
		a.aiCommandHistory !== b.aiCommandHistory ||
		a.shellCommandHistory !== b.shellCommandHistory ||
		a.agentSessionId !== b.agentSessionId ||
		a.statusMessage !== b.statusMessage ||
		a.thinkingStartTime !== b.thinkingStartTime ||
		a.busySource !== b.busySource ||
		a.executionQueue !== b.executionQueue ||
		a.bookmarked !== b.bookmarked ||
		a.isPianola !== b.isPianola ||
		a.cliActivity !== b.cliActivity ||
		a.activeTabId !== b.activeTabId ||
		a.activeFileTabId !== b.activeFileTabId ||
		a.activeBrowserTabId !== b.activeBrowserTabId ||
		a.activeTerminalTabId !== b.activeTerminalTabId ||
		a.activeGroupId !== b.activeGroupId ||
		a.filePreviewTabs !== b.filePreviewTabs ||
		a.browserTabs !== b.browserTabs ||
		a.terminalTabs !== b.terminalTabs ||
		a.unifiedTabOrder !== b.unifiedTabOrder ||
		a.tabGroups !== b.tabGroups ||
		a.agentError?.timestamp !== b.agentError?.timestamp ||
		a.agentError?.message !== b.agentError?.message ||
		a.agentErrorTabId !== b.agentErrorTabId ||
		a.agentErrorPaused !== b.agentErrorPaused ||
		a.sshRemote?.id !== b.sshRemote?.id ||
		a.sshRemote?.name !== b.sshRemote?.name ||
		a.sshRemote?.host !== b.sshRemote?.host ||
		a.sessionSshRemoteConfig?.workingDirOverride !== b.sessionSshRemoteConfig?.workingDirOverride ||
		!modeFieldsEqual(a, b) ||
		a.wizardState !== b.wizardState ||
		a.customPath !== b.customPath ||
		a.customEnvVars !== b.customEnvVars ||
		a.customModel !== b.customModel ||
		a.customEffort !== b.customEffort ||
		a.runOn !== b.runOn ||
		a.tierTargets !== b.tierTargets ||
		a.cyberAccessProgram !== b.cyberAccessProgram ||
		a.providerOverrides !== b.providerOverrides ||
		a.customContextWindow !== b.customContextWindow ||
		a.contextWindowSource !== b.contextWindowSource ||
		a.projectKnowledge !== b.projectKnowledge ||
		a.enableMaestroP !== b.enableMaestroP ||
		a.maestroPMode !== b.maestroPMode ||
		a.codexTransport !== b.codexTransport ||
		a.harnessControlMode !== b.harnessControlMode ||
		a.claudeInteractive?.mode !== b.claudeInteractive?.mode ||
		a.claudeInteractive?.lastUsageSnapshotKey !== b.claudeInteractive?.lastUsageSnapshotKey
	) {
		return false;
	}

	const aiA = a.aiTabs;
	const aiB = b.aiTabs;
	if (aiA !== aiB) {
		if (!aiA || !aiB || aiA.length !== aiB.length) return false;
		for (let i = 0; i < aiA.length; i++) {
			if (!mainPanelAiTabEqual(aiA[i], aiB[i])) return false;
		}
	}

	return true;
}
