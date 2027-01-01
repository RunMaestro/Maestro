import React, { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { RotateCw } from 'lucide-react';
import type { Theme } from '../../types';
import type { DevServerEntry } from '../../../shared/devServer';
import { parseLoopbackTarget } from '../../../shared/devServer';
import { updateSessionWith, useSessionStore } from '../../stores/sessionStore';
import { createBrowserTab } from '../../hooks/tabs/internal/browserTabHelpers';
import { insertAfterActiveInUnifiedTabOrder } from '../../utils/unifiedTabOrderUtils';

interface DevServerTabChipsProps {
	sessionId?: string;
	theme: Theme;
	activeBrowserTabId?: string | null;
	onBrowserTabSelect?: (tabId: string) => void;
}

/**
 * Dedicated dev-server chips in the Tab Bar for the active agent.
 *
 * Whenever a dev server is running for this agent, a persistent chip stays
 * reachable in the tab strip even if an OAuth/SSO redirect overwrites an open
 * browser tab or the user closes it: clicking the chip focuses the matching
 * browser tab (or opens a fresh dedicated one), and the inline restart icon
 * restarts a managed server (or reloads the dev server tab).
 */
export const DevServerTabChips = memo(function DevServerTabChips({
	sessionId,
	theme,
	activeBrowserTabId,
	onBrowserTabSelect,
}: DevServerTabChipsProps) {
	const [servers, setServers] = useState<DevServerEntry[]>([]);
	// Hold onto restarting server snapshots so the chip stays anchored in the Tab Bar
	// with a spinning amber indicator while the backend stops and respawns the process.
	const [restartingServers, setRestartingServers] = useState<Map<string, DevServerEntry>>(
		() => new Map()
	);

	const session = useSessionStore((s) =>
		sessionId ? (s.sessions.find((item) => item.id === sessionId) ?? null) : null
	);

	useEffect(() => {
		const api = window.maestro?.devServer;
		if (!api) return;
		let cancelled = false;
		void api
			.list()
			.then((list) => {
				if (!cancelled && Array.isArray(list)) setServers(list);
			})
			.catch(() => {
				// Bridge unavailable - leave empty.
			});
		const unsubscribe = api.onChanged((next) => {
			if (!cancelled && Array.isArray(next)) setServers(next);
		});
		return () => {
			cancelled = true;
			unsubscribe?.();
		};
	}, []);

	const matchingServers = useMemo(() => {
		if (!session) return [];
		const sessionCwd = session.cwd?.trim() || null;
		const matchesSession = (srv: DevServerEntry): boolean => {
			if (srv.sessionId && srv.sessionId === session.id) return true;
			if (sessionCwd && srv.cwd && srv.cwd === sessionCwd) return true;
			return false;
		};

		const statusRank = (status: DevServerEntry['status']): number => {
			if (status === 'running') return 3;
			if (status === 'starting') return 2;
			if (status === 'error') return 1;
			return 0;
		};

		const live = servers.filter((srv) => {
			if (srv.status === 'stopped') return false;
			if (srv.port === null && srv.status !== 'starting' && srv.status !== 'error') return false;
			return matchesSession(srv);
		});

		// Deduplicate entries that point at the same port (or same cwd when portless),
		// keeping the healthiest record (running > starting > error) so a stale errored
		// record never shows as a duplicate red chip next to a live green server.
		const deduped = new Map<string, DevServerEntry>();
		for (const srv of live) {
			const key = srv.port !== null ? `port:${srv.port}` : `cwd:${srv.cwd ?? srv.id}`;
			const prev = deduped.get(key);
			if (!prev || statusRank(srv.status) > statusRank(prev.status)) {
				deduped.set(key, srv);
			}
		}

		const result = Array.from(deduped.values());
		for (const [id, snapshot] of restartingServers.entries()) {
			if (!matchesSession(snapshot)) continue;
			const alreadyPresent = result.some(
				(s) =>
					s.id === id ||
					(snapshot.port !== null && s.port === snapshot.port) ||
					(snapshot.cwd && s.cwd && s.cwd === snapshot.cwd)
			);
			if (!alreadyPresent) {
				result.push({ ...snapshot, status: 'starting' });
			}
		}
		return result;
	}, [servers, session, restartingServers]);

	const openOrFocusServerTab = useCallback(
		(server: DevServerEntry, options?: { forceReload?: boolean }) => {
			if (!session || !server.port) return;
			const targetUrl = server.localUrl || `http://127.0.0.1:${server.port}/`;
			const existingTab = (session.browserTabs ?? []).find(
				(t) => parseLoopbackTarget(t.url)?.port === server.port
			);

			if (existingTab) {
				if (options?.forceReload) {
					updateSessionWith(session.id, (s) => ({
						...s,
						browserTabs: (s.browserTabs ?? []).map((t) =>
							t.id === existingTab.id ? { ...t, url: targetUrl, isLoading: true } : t
						),
						activeFileTabId: null,
						activeBrowserTabId: existingTab.id,
						activeTerminalTabId: null,
						inputMode: 'ai',
						activeGroupId: null,
					}));
					return;
				}
				if (onBrowserTabSelect) {
					onBrowserTabSelect(existingTab.id);
					return;
				}
				updateSessionWith(session.id, (s) => ({
					...s,
					activeFileTabId: null,
					activeBrowserTabId: existingTab.id,
					activeTerminalTabId: null,
					inputMode: 'ai',
					activeGroupId: null,
				}));
				return;
			}

			// No browser tab currently points at this dev server (closed or overwritten
			// by an off-host redirect like SSO): open a fresh dedicated tab for it.
			updateSessionWith(session.id, (s) => {
				const newTab = createBrowserTab(s.id, targetUrl, {
					title: server.label || `:${server.port}`,
					isLoading: true,
				});
				return {
					...s,
					browserTabs: [...(s.browserTabs ?? []), newTab],
					activeFileTabId: null,
					activeBrowserTabId: newTab.id,
					activeTerminalTabId: null,
					inputMode: 'ai',
					activeGroupId: null,
					unifiedTabOrder: insertAfterActiveInUnifiedTabOrder(s, {
						type: 'browser',
						id: newTab.id,
					}),
				};
			});
		},
		[session, onBrowserTabSelect]
	);

	const handleRestartServer = useCallback(
		async (e: React.MouseEvent, server: DevServerEntry) => {
			e.stopPropagation();
			if (!session || restartingServers.has(server.id)) return;
			const startApi = window.maestro?.devServer?.start;
			const targetCwd = server.cwd ?? session.cwd;

			if (server.kind === 'managed' && startApi && targetCwd) {
				setRestartingServers((prev) => {
					const next = new Map(prev);
					next.set(server.id, server);
					return next;
				});
				try {
					const res = await startApi({
						id: server.id,
						sessionId: session.id,
						sessionName: session.name,
						cwd: targetCwd,
						command: server.command ?? undefined,
						port: server.port ?? undefined,
						label: server.label || undefined,
						restart: true,
					});
					openOrFocusServerTab(res.server ?? server, { forceReload: true });
				} finally {
					setRestartingServers((prev) => {
						const next = new Map(prev);
						next.delete(server.id);
						return next;
					});
				}
				return;
			}

			openOrFocusServerTab(server, { forceReload: true });
		},
		[session, restartingServers, openOrFocusServerTab]
	);

	if (matchingServers.length === 0) return null;

	const activeTab = (session?.browserTabs ?? []).find((t) => t.id === activeBrowserTabId);
	const activePort = activeTab ? (parseLoopbackTarget(activeTab.url)?.port ?? null) : null;

	const hasMultipleServers = matchingServers.length > 1;

	return (
		<div
			className="flex items-center gap-1 shrink-0 self-center mb-1 ml-1"
			data-testid="tabbar-dev-server-chips"
		>
			{matchingServers.map((server) => {
				const isRestarting =
					restartingServers.has(server.id) ||
					Array.from(restartingServers.values()).some(
						(snap) => snap.cwd && server.cwd && snap.cwd === server.cwd
					);
				const isCurrent = server.port !== null && activePort === server.port;
				const portKey = server.port ?? server.id;
				const dotClass =
					isRestarting || server.status === 'starting'
						? 'bg-amber-400 animate-pulse'
						: server.status === 'running'
							? 'bg-green-500'
							: 'bg-red-400';

				return (
					<div
						key={server.id}
						className="flex items-center rounded border overflow-hidden transition-colors"
						style={{
							borderColor: isCurrent ? theme.colors.accent : theme.colors.border,
							backgroundColor: isCurrent ? 'rgba(139, 92, 246, 0.14)' : 'rgba(255, 255, 255, 0.04)',
						}}
						data-testid={`tabbar-dev-server-chip-${portKey}`}
					>
						<button
							type="button"
							onClick={() => openOrFocusServerTab(server)}
							disabled={server.port === null}
							className="flex items-center gap-1.5 px-2 py-0.5 text-xs font-medium hover:bg-white/10 transition-colors disabled:opacity-60"
							style={{ color: isCurrent ? theme.colors.textMain : theme.colors.textDim }}
							title={`${server.label} (${server.localUrl ?? (server.port ? `:${server.port}` : server.status)}) - click to open or focus dedicated dev server tab`}
							data-testid={`tabbar-dev-server-open-${portKey}`}
						>
							<span className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotClass}`} />
							<span>Dev Site</span>
							{hasMultipleServers && server.port !== null && (
								<span className="font-mono text-xs-plus opacity-75">:{server.port}</span>
							)}
						</button>
						<button
							type="button"
							onClick={(e) => void handleRestartServer(e, server)}
							disabled={isRestarting}
							className="flex items-center justify-center px-1.5 py-0.5 border-l hover:bg-white/10 transition-colors disabled:opacity-50"
							style={{
								borderColor: theme.colors.border,
								color: theme.colors.textDim,
							}}
							title={
								server.kind === 'managed'
									? `Restart dev server${server.port ? ` :${server.port}` : ''} and reload preview`
									: `Reload dev server${server.port ? ` :${server.port}` : ''} tab`
							}
							data-testid={`tabbar-dev-server-restart-${portKey}`}
						>
							<RotateCw className={`w-3 h-3 ${isRestarting ? 'animate-spin' : ''}`} />
						</button>
					</div>
				);
			})}
		</div>
	);
});
