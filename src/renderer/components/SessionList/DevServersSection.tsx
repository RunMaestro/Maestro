import { memo, useCallback, useEffect, useState } from 'react';
import { Copy, ExternalLink, Play, Plus, Server, Square } from 'lucide-react';
import type { Theme } from '../../types';
import type { DetectedDevCommand, DevServerEntry } from '../../../shared/devServer';
import { useSessionStore, selectActiveSession } from '../../stores/sessionStore';
import { safeClipboardWrite } from '../../utils/clipboard';
import { openUrl } from '../../utils/openUrl';

interface DevServersSectionProps {
	theme: Theme;
	activeUrlTab: 'local' | 'remote';
	setCopyFlash: (msg: string | null) => void;
}

/**
 * Dev Servers panel inside the LIVE overlay.
 *
 * Lists managed and auto-detected local dev servers with one-click copy/open
 * of their proxied LAN or Cloudflare tunnel URLs, plus Auto-Start for the
 * active agent's workspace and a manual port expose input.
 */
export const DevServersSection = memo(function DevServersSection({
	theme,
	activeUrlTab,
	setCopyFlash,
}: DevServersSectionProps) {
	const activeSession = useSessionStore(selectActiveSession);
	const [servers, setServers] = useState<DevServerEntry[]>([]);
	const [detectedProject, setDetectedProject] = useState<DetectedDevCommand | null>(null);
	const [starting, setStarting] = useState(false);
	const [showExposeInput, setShowExposeInput] = useState(false);
	const [exposePortValue, setExposePortValue] = useState('');
	const [errorMessage, setErrorMessage] = useState<string | null>(null);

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
				// Older host or bridge unavailable - leave empty.
			});
		const unsubscribe = api.onChanged((next) => {
			if (!cancelled && Array.isArray(next)) setServers(next);
		});
		return () => {
			cancelled = true;
			unsubscribe?.();
		};
	}, []);

	const handleAutoStart = useCallback(async () => {
		const api = window.maestro?.devServer;
		const cwd = activeSession?.cwd;
		if (!api || !cwd) return;
		setStarting(true);
		setErrorMessage(null);
		try {
			const res = await api.start({
				sessionId: activeSession.id,
				sessionName: activeSession.name,
				cwd,
			});
			if (!res.success) {
				setErrorMessage(res.error ?? 'Failed to start dev server');
			}
		} catch (err) {
			setErrorMessage(err instanceof Error ? err.message : String(err));
		} finally {
			setStarting(false);
		}
	}, [activeSession]);

	const handleExposeSubmit = useCallback(async () => {
		const api = window.maestro?.devServer;
		const port = parseInt(exposePortValue.trim(), 10);
		if (!api || !Number.isInteger(port) || port < 1 || port > 65535) {
			setErrorMessage('Enter a valid port (1-65535)');
			return;
		}
		setErrorMessage(null);
		try {
			const res = await api.expose({
				port,
				sessionId: activeSession?.id,
				sessionName: activeSession?.name,
				cwd: activeSession?.cwd,
			});
			if (!res.success) {
				setErrorMessage(res.error ?? 'Failed to expose port');
				return;
			}
			setExposePortValue('');
			setShowExposeInput(false);
		} catch (err) {
			setErrorMessage(err instanceof Error ? err.message : String(err));
		}
	}, [exposePortValue, activeSession]);

	const handleStop = useCallback(async (id: string) => {
		const api = window.maestro?.devServer;
		if (!api) return;
		setErrorMessage(null);
		try {
			await api.stop(id);
		} catch (err) {
			setErrorMessage(err instanceof Error ? err.message : String(err));
		}
	}, []);

	const pickDisplayUrl = (server: DevServerEntry): string | null => {
		if (activeUrlTab === 'local') {
			return server.lanUrl ?? server.localUrl ?? server.tunnelUrl;
		}
		return server.tunnelUrl ?? server.lanUrl ?? server.localUrl;
	};

	const activeCwdHasServer = Boolean(
		activeSession?.cwd && servers.some((s) => s.cwd === activeSession.cwd && s.status !== 'stopped')
	);

	// Only offer a manual Start button when the active workspace actually has a
	// detected runnable project and isn't already running (otherwise servers are
	// auto-detected / auto-started when agents run web code).
	useEffect(() => {
		const cwd = activeSession?.cwd;
		const detect = window.maestro?.devServer?.detect;
		if (!cwd || !detect || activeCwdHasServer) {
			setDetectedProject(null);
			return;
		}
		let cancelled = false;
		void detect(cwd)
			.then((detected) => {
				if (!cancelled) setDetectedProject(detected ?? null);
			})
			.catch(() => {
				if (!cancelled) setDetectedProject(null);
			});
		return () => {
			cancelled = true;
		};
	}, [activeSession?.cwd, activeCwdHasServer]);

	return (
		<div
			className="p-3 border-b"
			style={{ borderColor: theme.colors.border }}
			data-testid="live-dev-servers-section"
		>
			<div className="flex items-center justify-between gap-2">
				<div className="min-w-0">
					<div className="flex items-center gap-1.5">
						<Server className="w-3 h-3 shrink-0" style={{ color: theme.colors.textDim }} />
						<span className="text-2xs uppercase font-bold" style={{ color: theme.colors.textDim }}>
							Dev Servers
						</span>
					</div>
					<div className="text-3xs mt-0.5" style={{ color: theme.colors.textDim, opacity: 0.7 }}>
						Auto-started &amp; proxied through this tunnel when agents run web apps
					</div>
				</div>

				<div className="flex items-center gap-1 shrink-0">
					{activeSession?.cwd && detectedProject && !activeCwdHasServer && (
						<button
							type="button"
							onClick={() => void handleAutoStart()}
							disabled={starting}
							className="flex items-center gap-1 px-2 py-1 rounded text-3xs font-medium transition-colors hover:bg-white/10 border disabled:opacity-50"
							style={{
								color: theme.colors.accent,
								borderColor: theme.colors.border,
							}}
							title={`Start ${detectedProject.label} dev server in ${activeSession.cwd}`}
							data-testid="dev-server-auto-start-btn"
						>
							<Play className="w-2.5 h-2.5" />
							<span>{starting ? 'Starting…' : 'Start'}</span>
						</button>
					)}
					<button
						type="button"
						onClick={() => {
							setShowExposeInput((v) => !v);
							setErrorMessage(null);
						}}
						className="flex items-center gap-0.5 px-1.5 py-1 rounded text-3xs transition-colors hover:bg-white/10 border"
						style={{
							color: theme.colors.textDim,
							borderColor: theme.colors.border,
						}}
						title="Expose an already-running local port through the tunnel"
						data-testid="dev-server-expose-toggle-btn"
					>
						<Plus className="w-2.5 h-2.5" />
						<span>Port</span>
					</button>
				</div>
			</div>

			{showExposeInput && (
				<div className="mt-2 flex items-center gap-1.5">
					<input
						type="text"
						inputMode="numeric"
						pattern="[0-9]*"
						value={exposePortValue}
						onChange={(e) => setExposePortValue(e.target.value.replace(/[^0-9]/g, ''))}
						onKeyDown={(e) => {
							if (e.key === 'Enter') {
								e.preventDefault();
								void handleExposeSubmit();
							} else if (e.key === 'Escape') {
								setShowExposeInput(false);
							}
						}}
						placeholder="e.g. 3000"
						className="flex-1 px-2 py-1 text-2xs font-mono rounded border outline-none"
						style={{
							backgroundColor: theme.colors.bgActivity,
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
						data-testid="dev-server-expose-port-input"
					/>
					<button
						type="button"
						onClick={() => void handleExposeSubmit()}
						className="px-2 py-1 rounded text-2xs font-medium border hover:bg-white/10 transition-colors"
						style={{
							color: theme.colors.accent,
							borderColor: theme.colors.border,
						}}
						data-testid="dev-server-expose-submit-btn"
					>
						Expose
					</button>
				</div>
			)}

			{errorMessage && (
				<div className="mt-2 text-2xs text-red-400" role="alert">
					{errorMessage}
				</div>
			)}

			{servers.length > 0 && (
				<div className="mt-2 space-y-1.5">
					{servers.map((server) => {
						const url = pickDisplayUrl(server);
						const dotColor =
							server.status === 'running'
								? '#22c55e'
								: server.status === 'starting'
									? '#eab308'
									: '#ef4444';
						return (
							<div
								key={server.id}
								className="p-2 rounded border"
								style={{
									backgroundColor: theme.colors.bgActivity,
									borderColor: theme.colors.border,
								}}
								data-testid={`dev-server-item-${server.id}`}
							>
								<div className="flex items-center justify-between gap-1.5">
									<div className="flex items-center gap-1.5 min-w-0">
										<span
											className={`w-2 h-2 rounded-full shrink-0 ${
												server.status === 'starting' ? 'animate-pulse' : ''
											}`}
											style={{ backgroundColor: dotColor }}
										/>
										<span
											className="text-2xs font-medium truncate"
											style={{ color: theme.colors.textMain }}
											title={server.label}
										>
											{server.label}
										</span>
										{server.port !== null && (
											<span
												className="text-3xs font-mono shrink-0"
												style={{ color: theme.colors.textDim }}
											>
												:{server.port}
											</span>
										)}
									</div>

									<div className="flex items-center gap-0.5 shrink-0">
										{url && (
											<>
												<button
													type="button"
													onClick={() => {
														safeClipboardWrite(url);
														setCopyFlash(
															url === server.tunnelUrl
																? 'Tunnel preview URL copied!'
																: 'Preview URL copied!'
														);
													}}
													className="p-1 rounded hover:bg-white/10 transition-colors"
													title="Copy preview URL"
												>
													<Copy className="w-3 h-3" style={{ color: theme.colors.textDim }} />
												</button>
												<button
													type="button"
													onClick={() => openUrl(url)}
													className="p-1 rounded hover:bg-white/10 transition-colors"
													title="Open preview in browser"
												>
													<ExternalLink
														className="w-3 h-3"
														style={{ color: theme.colors.textDim }}
													/>
												</button>
											</>
										)}
										<button
											type="button"
											onClick={() => void handleStop(server.id)}
											className="p-1 rounded hover:bg-red-500/20 text-red-400 transition-colors"
											title={server.kind === 'managed' ? 'Stop dev server' : 'Remove exposed port'}
										>
											<Square className="w-2.5 h-2.5" />
										</button>
									</div>
								</div>

								{url && (
									<div
										className={`mt-1 text-3xs font-mono truncate ${
											url === server.tunnelUrl ? 'text-blue-400' : 'text-green-400'
										}`}
										title={url}
									>
										{url.replace(/^https?:\/\//, '')}
									</div>
								)}
								{server.error && (
									<div className="mt-1 text-3xs text-red-400 truncate" title={server.error}>
										{server.error}
									</div>
								)}
							</div>
						);
					})}
				</div>
			)}
		</div>
	);
});
