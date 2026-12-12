import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CornerDownRight, GitFork, Network, RefreshCw, Sparkles, User } from 'lucide-react';
import type { AITab, Session, Theme } from '../../types';
import type { OmpSessionTreeNode, OmpSessionTreeResult } from '../../../shared/ompWorkbench';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import {
	formatUserFacingBridgeError,
	isBridgeRecoverableReadError,
	isBridgeTransportReady,
	WEB_BRIDGE_STATE_EVENT,
	withBridgeReadRecovery,
} from '../../../shared/bridgeError';
import { Modal } from '../ui/Modal';
import { selectOmpRuntimeForTab, useOmpWorkbenchStore } from '../../stores/ompWorkbenchStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';

interface OmpSessionTreeModalProps {
	theme: Theme;
	isOpen: boolean;
	session?: Session;
	activeTab?: AITab;
	onClose: () => void;
}

interface FlatTreeRow {
	node: OmpSessionTreeNode;
	branchDepth: number;
	isBranchStart: boolean;
	isBranchPoint: boolean;
}

/**
 * Flatten the session tree so linear single-child chains stay aligned at the
 * same column and indentation only increments at actual branch forks
 * (`children.length > 1`).
 */
function flattenTree(
	nodes: OmpSessionTreeNode[],
	branchDepth = 0,
	isBranchStart = false,
	out: FlatTreeRow[] = []
): FlatTreeRow[] {
	for (const node of nodes) {
		const forks = node.children.length > 1;
		out.push({
			node,
			branchDepth,
			isBranchStart,
			isBranchPoint: forks,
		});
		if (node.children.length === 1) {
			flattenTree(node.children, branchDepth, false, out);
		} else if (forks) {
			const nextDepth = Math.min(branchDepth + 1, 8);
			for (const child of node.children) {
				flattenTree([child], nextDepth, true, out);
			}
		}
	}
	return out;
}

function findPathToLeaf(
	nodes: OmpSessionTreeNode[],
	targetId: string | null,
	path: Set<string> = new Set()
): boolean {
	if (!targetId) return false;
	for (const node of nodes) {
		if (node.id === targetId) {
			path.add(node.id);
			return true;
		}
		if (findPathToLeaf(node.children, targetId, path)) {
			path.add(node.id);
			return true;
		}
	}
	return false;
}

function formatNodeTime(timestamp?: string): string | null {
	if (!timestamp) return null;
	const ms = Date.parse(timestamp);
	if (!Number.isFinite(ms)) return null;
	return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/**
 * Interactive OMP Session Tree viewer & branch navigator (`/tree` / `Alt+Meta+Shift+B`).
 * Reads directly from the warm OMP RPC `get_tree` (or streams the JSONL session
 * file when cold) and supports live `navigate_tree` and `fork`.
 */
export function OmpSessionTreeModal({
	theme,
	isOpen,
	session,
	activeTab,
	onClose,
}: OmpSessionTreeModalProps) {
	const sessionsMap = useOmpWorkbenchStore((s) => s.sessions);
	const navigateTree = useOmpWorkbenchStore((s) => s.navigateTree);
	const forkTree = useOmpWorkbenchStore((s) => s.forkTree);
	const treeShortcut = useSettingsStore((s) => s.shortcuts.ompSessionTree);
	const isPhone = usePhoneLayout();
	const isRemoteSession = Boolean(session?.sshRemoteId || session?.sessionSshRemoteConfig?.enabled);

	const [tree, setTree] = useState<OmpSessionTreeResult | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [waitingForReconnect, setWaitingForReconnect] = useState(false);
	const [filter, setFilter] = useState('');
	const [showMetadata, setShowMetadata] = useState(false);
	const [busyNodeId, setBusyNodeId] = useState<string | null>(null);
	const filterRef = useRef<HTMLInputElement>(null);
	const loadAbortRef = useRef<AbortController | null>(null);

	const runtime = selectOmpRuntimeForTab(sessionsMap, session?.id, activeTab?.id);
	const processKey = session
		? activeTab
			? `${session.id}-ai-${activeTab.id}`
			: `${session.id}-ai`
		: undefined;
	const sessionFilePath = runtime?.liveState?.sessionFile ?? activeTab?.agentSessionId ?? undefined;

	const loadTree = useCallback(async () => {
		if (!processKey) return;
		loadAbortRef.current?.abort();
		const controller = new AbortController();
		loadAbortRef.current = controller;
		setLoading(true);
		setWaitingForReconnect(false);
		setError(null);
		try {
			const res = await withBridgeReadRecovery(
				() =>
					window.maestro?.ompWorkbench?.getSessionTree({
						sessionId: processKey,
						tabId: activeTab?.id,
						sessionFilePath,
					}) ?? Promise.resolve(undefined),
				{ signal: controller.signal }
			);
			if (controller.signal.aborted) return;
			setTree(res ?? null);
			setWaitingForReconnect(false);
		} catch (err) {
			if (controller.signal.aborted) return;
			setTree(null);
			setWaitingForReconnect(isBridgeRecoverableReadError(err));
			setError(formatUserFacingBridgeError(err, 'Failed to load session tree.'));
		} finally {
			if (!controller.signal.aborted) setLoading(false);
		}
	}, [processKey, activeTab?.id, sessionFilePath]);

	useEffect(() => {
		if (!isOpen) {
			loadAbortRef.current?.abort();
			return;
		}
		void loadTree();
		return () => {
			loadAbortRef.current?.abort();
		};
	}, [isOpen, loadTree]);

	useEffect(() => {
		if (!isOpen || !waitingForReconnect) return;
		if (isBridgeTransportReady()) {
			void loadTree();
			return;
		}
		const onBridgeState = () => {
			if (isBridgeTransportReady()) {
				void loadTree();
			}
		};
		window.addEventListener(WEB_BRIDGE_STATE_EVENT, onBridgeState);
		return () => window.removeEventListener(WEB_BRIDGE_STATE_EVENT, onBridgeState);
	}, [isOpen, waitingForReconnect, loadTree]);

	const activePathIds = useMemo(() => {
		const path = new Set<string>();
		if (tree) findPathToLeaf(tree.roots, tree.leafId, path);
		return path;
	}, [tree]);

	const rows = useMemo(() => {
		if (!tree) return [];
		const flat = flattenTree(tree.roots);
		const q = filter.trim().toLowerCase();
		return flat.filter(({ node }) => {
			if (
				!showMetadata &&
				node.type !== 'message' &&
				node.type !== 'compaction' &&
				node.type !== 'branch_summary'
			) {
				return false;
			}
			if (!q) return true;
			return (
				node.id.toLowerCase().includes(q) ||
				node.label.toLowerCase().includes(q) ||
				(node.preview?.toLowerCase().includes(q) ?? false)
			);
		});
	}, [tree, filter, showMetadata]);

	if (!isOpen) return null;

	const shortcutLabel = treeShortcut?.keys?.length ? formatShortcutKeys(treeShortcut.keys) : '';

	const handleEscape = () => {
		if (filter.trim()) {
			setFilter('');
			return;
		}
		onClose();
	};

	const handleNavigate = async (entryId: string) => {
		if (!processKey || !runtime?.warm) return;
		setBusyNodeId(entryId);
		try {
			const ok = await navigateTree(processKey, activeTab?.id, entryId);
			if (ok) {
				await loadTree();
			}
		} finally {
			setBusyNodeId(null);
		}
	};

	const handleFork = async (entryId: string) => {
		if (!processKey || !runtime?.warm) return;
		setBusyNodeId(entryId);
		try {
			const ok = await forkTree(processKey, activeTab?.id, entryId);
			if (ok) {
				await loadTree();
			}
		} finally {
			setBusyNodeId(null);
		}
	};

	const modalFooter = (
		<div
			className="w-full flex items-center justify-between text-xs-plus select-none"
			style={{ color: theme.colors.textDim }}
		>
			<span>Slash command: /tree · Esc close</span>
			{shortcutLabel && <span>Shortcut: {shortcutLabel}</span>}
		</div>
	);

	return (
		<Modal
			theme={theme}
			title="OMP Session Tree"
			subtitle={
				tree
					? `${tree.source === 'rpc' ? 'Live warm RPC tree' : 'Transcript JSONL tree'} · ${rows.length} node${rows.length === 1 ? '' : 's'}`
					: 'Inspect branches, switch leaves, or fork in place'
			}
			priority={MODAL_PRIORITIES.OMP_SESSION_TREE}
			onClose={onClose}
			onEscape={handleEscape}
			initialFocusRef={filterRef}
			headerIcon={<Network className="w-4 h-4" style={{ color: theme.colors.accent }} />}
			width={880}
			scaleWidthWithFont={false}
			defaultSize={{ width: 880, height: 660 }}
			minSize={{ width: 600, height: 420 }}
			maxHeight="88vh"
			closeOnBackdropClick={true}
			contentClassName="p-4 flex flex-col flex-1 min-h-0 overflow-hidden"
			footer={isPhone ? undefined : modalFooter}
			resizeKey="omp-session-tree"
		>
			<div className="select-none flex flex-col gap-3 flex-1 min-h-0">
				<div className="flex flex-col sm:flex-row sm:items-center gap-2 shrink-0">
					<input
						ref={filterRef}
						type="text"
						value={filter}
						onChange={(e) => setFilter(e.target.value)}
						placeholder={
							isPhone
								? 'Filter nodes...'
								: 'Filter messages, compactions, branch summaries, or node IDs...'
						}
						className="w-full sm:flex-1 px-3 py-2 sm:py-1.5 rounded-lg sm:rounded text-base sm:text-xs outline-none select-text"
						style={{
							backgroundColor: theme.colors.bgMain,
							color: theme.colors.textMain,
							border: `1px solid ${theme.colors.border}`,
						}}
					/>
					<div className="flex items-center justify-between sm:justify-end gap-2 shrink-0">
						<label
							className="flex items-center gap-1.5 text-xs cursor-pointer shrink-0"
							style={{ color: theme.colors.textDim }}
						>
							<input
								type="checkbox"
								checked={showMetadata}
								onChange={(e) => setShowMetadata(e.target.checked)}
								style={{
									accentColor: theme.colors.accent,
									colorScheme: theme.mode === 'light' ? 'light' : 'dark',
								}}
							/>
							Model/effort nodes
						</label>
						<button
							type="button"
							onClick={() => void loadTree()}
							className="px-2.5 py-1.5 rounded text-xs flex items-center gap-1 hover:bg-[var(--bg-hover-wash)] shrink-0"
							style={{ color: theme.colors.textDim, border: `1px solid ${theme.colors.border}` }}
						>
							<RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
							Refresh
						</button>
					</div>
				</div>

				{!runtime?.warm && (
					<div
						className="rounded border px-3 py-2 text-xs"
						style={{
							borderColor: theme.colors.border,
							backgroundColor: `${theme.colors.accent}10`,
							color: theme.colors.textDim,
						}}
					>
						Read-only view: send a prompt to warm up this OMP tab to enable 1-click branch switching
						and in-place forking.
					</div>
				)}

				{loading && rows.length === 0 ? (
					<div
						className="flex-1 flex items-center justify-center rounded-lg border p-8 text-xs"
						style={{
							borderColor: theme.colors.border,
							backgroundColor: theme.colors.bgMain,
							color: theme.colors.textDim,
						}}
					>
						Loading OMP session tree...
					</div>
				) : error ? (
					<div
						role="alert"
						className="flex-1 flex flex-col items-center justify-center gap-3 rounded-lg border p-8 text-center"
						style={{
							borderColor: theme.colors.border,
							backgroundColor: theme.colors.bgMain,
							color: theme.colors.error,
						}}
					>
						<p className="text-xs max-w-md">{error}</p>
						<button
							type="button"
							onClick={() => void loadTree()}
							className="px-3 py-1.5 rounded text-xs font-medium border hover:bg-[var(--bg-hover-wash)]"
							style={{
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
						>
							Retry
						</button>
					</div>
				) : rows.length === 0 ? (
					<div
						className="flex-1 flex flex-col items-center justify-center rounded-lg border p-8 text-center"
						style={{
							borderColor: theme.colors.border,
							backgroundColor: theme.colors.bgMain,
							color: theme.colors.textDim,
						}}
					>
						<Network className="w-6 h-6 mb-2 opacity-60" />
						<p className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							No tree nodes available yet
						</p>
						<p className="text-xs mt-1 max-w-md">
							{isRemoteSession
								? 'Remote SSH session trees require an active warm RPC session. Send a prompt in this tab to load its live branch tree.'
								: 'Start a turn in an OMP session (or resume an existing OMP transcript) to inspect and navigate its branch tree here.'}
						</p>
					</div>
				) : (
					<div
						className="flex-1 min-h-0 rounded-lg border divide-y overflow-y-auto"
						style={{
							borderColor: theme.colors.border,
							backgroundColor: theme.colors.bgMain,
						}}
					>
						{rows.map(({ node, branchDepth, isBranchStart, isBranchPoint }) => {
							const isLeaf = tree?.leafId === node.id;
							const onActivePath = activePathIds.has(node.id);
							const isUser = node.role === 'user';
							const isCompaction = node.type === 'compaction' || node.type === 'branch_summary';
							const timeLabel = formatNodeTime(node.timestamp);
							return (
								<div
									key={node.id}
									className="px-3 py-2 flex items-center justify-between gap-3 transition-colors hover:bg-[var(--bg-hover-wash)]"
									style={{
										borderColor: theme.colors.border,
										backgroundColor: isLeaf ? `${theme.colors.accent}16` : 'transparent',
										borderLeft: onActivePath
											? `2px solid ${theme.colors.accent}`
											: '2px solid transparent',
										paddingLeft: `${12 + branchDepth * 20}px`,
									}}
								>
									<div className="min-w-0 flex-1">
										<div className="flex items-center gap-1.5 flex-wrap">
											{isBranchStart && <CornerDownRight className="w-3 h-3 opacity-60 shrink-0" />}
											{isUser ? (
												<User className="w-3 h-3 shrink-0" style={{ color: theme.colors.accent }} />
											) : isCompaction ? (
												<Sparkles
													className="w-3 h-3 shrink-0"
													style={{ color: theme.colors.warning }}
												/>
											) : null}
											<span
												className="text-xs font-semibold"
												style={{
													color: isUser
														? theme.colors.accent
														: isCompaction
															? theme.colors.warning
															: theme.colors.textMain,
												}}
											>
												{node.label}
											</span>
											<span
												className="text-2xs font-mono opacity-60"
												style={{ color: theme.colors.textDim }}
											>
												{node.id.slice(0, 8)}
											</span>
											{timeLabel && (
												<span
													className="text-2xs opacity-50"
													style={{ color: theme.colors.textDim }}
												>
													{timeLabel}
												</span>
											)}
											{isLeaf && (
												<span
													className="text-2xs px-1.5 py-0.5 rounded font-semibold uppercase"
													style={{
														backgroundColor: `${theme.colors.success}22`,
														color: theme.colors.success,
													}}
												>
													HEAD
												</span>
											)}
											{isBranchPoint && (
												<span
													className="text-2xs px-1.5 py-0.5 rounded font-mono"
													style={{
														backgroundColor: `${theme.colors.accent}18`,
														color: theme.colors.accent,
													}}
												>
													{node.children.length} branches
												</span>
											)}
										</div>
										{node.preview && (
											<div
												className="text-xs-plus truncate mt-0.5 select-text"
												style={{ color: theme.colors.textDim }}
											>
												{node.preview}
											</div>
										)}
									</div>

									{runtime?.warm && (
										<div className="flex items-center gap-1.5 shrink-0">
											{!isLeaf && (
												<button
													type="button"
													disabled={busyNodeId === node.id}
													onClick={() => void handleNavigate(node.id)}
													className="px-2 py-0.5 rounded text-2xs font-medium transition-all hover:brightness-110 disabled:opacity-50"
													style={{
														backgroundColor: `${theme.colors.accent}20`,
														color: theme.colors.accent,
														border: `1px solid ${theme.colors.accent}55`,
													}}
												>
													Switch
												</button>
											)}
											<button
												type="button"
												disabled={busyNodeId === node.id}
												onClick={() => void handleFork(node.id)}
												className="px-2 py-0.5 rounded text-2xs font-medium flex items-center gap-1 transition-all hover:bg-[var(--bg-hover-wash)] disabled:opacity-50"
												style={{
													backgroundColor: `${theme.colors.border}40`,
													color: theme.colors.textMain,
													border: `1px solid ${theme.colors.border}`,
												}}
												title="Fork a new branch from this node"
											>
												<GitFork className="w-2.5 h-2.5" />
												Fork
											</button>
										</div>
									)}
								</div>
							);
						})}
					</div>
				)}
			</div>
		</Modal>
	);
}
