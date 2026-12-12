import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
	Check,
	CheckCircle2,
	Clock,
	Download,
	ExternalLink,
	Folder,
	Loader2,
	RefreshCw,
	Search,
	X,
} from 'lucide-react';
import type { Theme } from '../../types';
import type { OmpRecentSessionCandidate } from '../../../shared/ompWorkbench';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import {
	formatUserFacingBridgeError,
	isBridgeRecoverableReadError,
	isBridgeTransportReady,
	WEB_BRIDGE_STATE_EVENT,
	withBridgeReadRecovery,
} from '../../../shared/bridgeError';
import { Modal } from '../ui/Modal';
import { isImeComposing } from '../../utils/ime';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';
import { useSessionStore } from '../../stores/sessionStore';
import {
	findExistingThreadForCandidate,
	focusExistingImportedThread,
	importRecentSessionsAsThreads,
} from '../../services/ompSessionImporter';

interface OmpImportSessionsModalProps {
	theme: Theme;
	isOpen: boolean;
	onClose: () => void;
}

const WINDOW_PRESETS: Array<{ label: string; hours: number }> = [
	{ label: '6h', hours: 6 },
	{ label: '12h', hours: 12 },
	{ label: '24h', hours: 24 },
	{ label: '48h', hours: 48 },
	{ label: '7d', hours: 24 * 7 },
	{ label: '30d', hours: 24 * 30 },
];

function candidateKey(item: Pick<OmpRecentSessionCandidate, 'provider' | 'sessionId'>): string {
	return `${item.provider}::${item.sessionId}`;
}

function formatRelativeAge(timestampMs: number, nowMs: number): string {
	const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
	if (diffSec < 60) return 'just now';
	const diffMin = Math.floor(diffSec / 60);
	if (diffMin < 60) return `${diffMin}m ago`;
	const diffHrs = Math.floor(diffMin / 60);
	if (diffHrs < 48) return `${diffHrs}h ago`;
	const diffDays = Math.floor(diffHrs / 24);
	return `${diffDays}d ago`;
}

function compactPath(fullPath: string, tailSegments = 3): string {
	if (!fullPath) return '';
	const normalized = fullPath.replace(/\\/g, '/');
	const parts = normalized.split('/').filter(Boolean);
	if (parts.length <= tailSegments) return parts.join('/');
	return `.../${parts.slice(-tailSegments).join('/')}`;
}

function cleanSessionTitle(raw: string): string {
	return (
		raw
			.replace(/[\uE000-\uF8FF\uFFFD]/g, '')
			.replace(/[\u{F0000}-\u{10FFFF}]/gu, '')
			.replace(/^[\s┃│▎▍▌▋▊▉█•·|-]+/, '')
			.trim() || raw.trim()
	);
}

function formatWindowSummary(hours: number): string {
	if (hours % 24 === 0 && hours >= 48) {
		return `${hours / 24}d`;
	}
	return `${hours}h`;
}

export function OmpImportSessionsModal({ theme, isOpen, onClose }: OmpImportSessionsModalProps) {
	const isPhone = usePhoneLayout();
	const sessionsInMaestro = useSessionStore((s) => s.sessions);

	const [sinceHours, setSinceHours] = useState<number>(24);
	const [customHoursInput, setCustomHoursInput] = useState<string>('24');
	const [candidates, setCandidates] = useState<OmpRecentSessionCandidate[]>([]);
	const [loading, setLoading] = useState(false);
	const [importing, setImporting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [waitingForReconnect, setWaitingForReconnect] = useState(false);
	const [query, setQuery] = useState('');
	const [providerFilter, setProviderFilter] = useState<string>('all');
	const [hideImported, setHideImported] = useState(false);
	const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
	const [scannedAt, setScannedAt] = useState<number>(() => Date.now());

	const searchInputRef = useRef<HTMLInputElement>(null);
	const requestCounterRef = useRef(0);
	const fetchAbortRef = useRef<AbortController | null>(null);

	const fetchSessions = useCallback(async (hours: number) => {
		fetchAbortRef.current?.abort();
		const controller = new AbortController();
		fetchAbortRef.current = controller;
		const reqId = ++requestCounterRef.current;
		setLoading(true);
		setWaitingForReconnect(false);
		setError(null);
		try {
			const res = await withBridgeReadRecovery(
				() =>
					window.maestro?.ompWorkbench?.listRecentSessions({
						sinceHours: hours,
						limit: 250,
					}) ?? Promise.resolve(undefined),
				{ signal: controller.signal }
			);
			if (requestCounterRef.current !== reqId) return;
			const list = res?.sessions ?? [];
			setCandidates(list);
			setScannedAt(res?.scannedAt ?? Date.now());
			setWaitingForReconnect(false);
			// Drop any selected keys no longer in the result set
			const availableKeys = new Set(list.map(candidateKey));
			setSelectedKeys((prev) => {
				if (prev.size === 0) return prev;
				const next = new Set<string>();
				for (const k of prev) {
					if (availableKeys.has(k)) next.add(k);
				}
				return next;
			});
		} catch (err) {
			if (requestCounterRef.current !== reqId) return;
			setCandidates([]);
			setWaitingForReconnect(isBridgeRecoverableReadError(err));
			setError(formatUserFacingBridgeError(err, 'Failed to scan recent sessions.'));
		} finally {
			if (requestCounterRef.current === reqId) {
				setLoading(false);
			}
		}
	}, []);

	// Reset filters/selection ONLY when the modal opens fresh, never when the user
	// widens or narrows the lookback window (`sinceHours`).
	useEffect(() => {
		if (!isOpen) {
			fetchAbortRef.current?.abort();
			return;
		}
		setQuery('');
		setProviderFilter('all');
		setSelectedKeys(new Set());
	}, [isOpen]);

	useEffect(() => {
		if (!isOpen) return;
		void fetchSessions(sinceHours);
		return () => {
			fetchAbortRef.current?.abort();
		};
	}, [isOpen, sinceHours, fetchSessions]);

	useEffect(() => {
		if (!isOpen || !waitingForReconnect) return;
		if (isBridgeTransportReady()) {
			void fetchSessions(sinceHours);
			return;
		}
		const onBridgeState = () => {
			if (isBridgeTransportReady()) {
				void fetchSessions(sinceHours);
			}
		};
		window.addEventListener(WEB_BRIDGE_STATE_EVENT, onBridgeState);
		return () => window.removeEventListener(WEB_BRIDGE_STATE_EVENT, onBridgeState);
	}, [isOpen, waitingForReconnect, sinceHours, fetchSessions]);

	const existingMatchByKey = useMemo(() => {
		const map = new Map<string, ReturnType<typeof findExistingThreadForCandidate>>();
		for (const item of candidates) {
			map.set(candidateKey(item), findExistingThreadForCandidate(sessionsInMaestro, item));
		}
		return map;
	}, [candidates, sessionsInMaestro]);

	const providerCounts = useMemo(() => {
		const counts = new Map<string, number>();
		for (const item of candidates) {
			if (hideImported && existingMatchByKey.get(candidateKey(item))) continue;
			counts.set(item.provider, (counts.get(item.provider) ?? 0) + 1);
		}
		return [...counts.entries()].sort((a, b) => b[1] - a[1]);
	}, [candidates, hideImported, existingMatchByKey]);

	const visiblePoolCount = useMemo(
		() =>
			hideImported
				? candidates.filter((item) => !existingMatchByKey.get(candidateKey(item))).length
				: candidates.length,
		[candidates, hideImported, existingMatchByKey]
	);

	const filtered = useMemo(() => {
		const q = query.trim().toLowerCase();
		const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
		return candidates.filter((item) => {
			if (providerFilter !== 'all' && item.provider !== providerFilter) return false;
			if (hideImported && existingMatchByKey.get(candidateKey(item))) return false;
			if (tokens.length === 0) return true;
			const providerLabel = getAgentDisplayName(item.provider as never);
			const hay =
				`${item.title} ${item.firstMessage} ${item.cwd} ${item.provider} ${providerLabel}`.toLowerCase();
			return tokens.every((tok) => hay.includes(tok));
		});
	}, [candidates, providerFilter, hideImported, existingMatchByKey, query]);

	const selectableVisible = useMemo(
		() => filtered.filter((item) => !existingMatchByKey.get(candidateKey(item))),
		[filtered, existingMatchByKey]
	);

	const allVisibleSelected =
		selectableVisible.length > 0 &&
		selectableVisible.every((item) => selectedKeys.has(candidateKey(item)));

	const toggleOne = (item: OmpRecentSessionCandidate) => {
		const key = candidateKey(item);
		if (existingMatchByKey.get(key)) return;
		setSelectedKeys((prev) => {
			const next = new Set(prev);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	};

	const toggleSelectAllVisible = () => {
		if (selectableVisible.length === 0) return;
		setSelectedKeys((prev) => {
			const next = new Set(prev);
			if (allVisibleSelected) {
				for (const item of selectableVisible) {
					next.delete(candidateKey(item));
				}
			} else {
				for (const item of selectableVisible) {
					next.add(candidateKey(item));
				}
			}
			return next;
		});
	};

	const applyPresetHours = (hours: number) => {
		setSinceHours(hours);
		setCustomHoursInput(String(hours));
	};

	const commitCustomHours = () => {
		const parsed = Number.parseInt(customHoursInput.trim(), 10);
		if (!Number.isFinite(parsed) || parsed <= 0) {
			setCustomHoursInput(String(sinceHours));
			return;
		}
		const clamped = Math.max(1, Math.min(24 * 30, parsed));
		setCustomHoursInput(String(clamped));
		if (clamped !== sinceHours) {
			setSinceHours(clamped);
		}
	};

	const handleImport = async () => {
		if (importing) return;
		const chosen = candidates.filter(
			(item) => selectedKeys.has(candidateKey(item)) && !existingMatchByKey.get(candidateKey(item))
		);
		if (chosen.length === 0) return;
		setImporting(true);
		try {
			await importRecentSessionsAsThreads(chosen);
			onClose();
		} catch (err) {
			setError(err instanceof Error ? err.message : 'Failed to import selected sessions.');
		} finally {
			setImporting(false);
		}
	};

	const handleOpenExisting = (item: OmpRecentSessionCandidate) => {
		const match = existingMatchByKey.get(candidateKey(item));
		if (!match) return;
		focusExistingImportedThread(match);
		onClose();
	};

	const handleEscape = () => {
		if (query.trim()) {
			setQuery('');
			return;
		}
		onClose();
	};

	if (!isOpen) return null;

	const selectedCount = [...selectedKeys].filter((k) => !existingMatchByKey.get(k)).length;
	const alreadyImportedCount = candidates.filter((item) =>
		Boolean(existingMatchByKey.get(candidateKey(item)))
	).length;

	const modalFooter = (
		<div
			className={`w-full flex ${isPhone ? 'flex-col gap-2.5' : 'items-center justify-between gap-2'}`}
		>
			<div
				className="flex items-center justify-between gap-2 min-w-0 text-xs-plus"
				style={{ color: theme.colors.textDim }}
			>
				{loading && candidates.length === 0 ? (
					<span className="truncate">Scanning recent sessions...</span>
				) : error ? (
					<span className="truncate font-medium" style={{ color: theme.colors.error }}>
						Scan failed
					</span>
				) : selectedCount > 0 ? (
					<span className="truncate font-medium" style={{ color: theme.colors.textMain }}>
						{selectedCount} selected
					</span>
				) : (
					<span className="truncate">
						{filtered.length !== candidates.length
							? `Showing ${filtered.length} of ${candidates.length}`
							: `${candidates.length} found`}
						{!isPhone ? ` in last ${formatWindowSummary(sinceHours)}` : ''}
						{alreadyImportedCount > 0 ? ` · ${alreadyImportedCount} imported` : ''}
					</span>
				)}
				{isPhone && selectableVisible.length > 0 && (
					<button
						type="button"
						onClick={toggleSelectAllVisible}
						data-import-select-all
						className="text-xs font-medium shrink-0 active:opacity-70"
						style={{ color: theme.colors.accent }}
					>
						{allVisibleSelected ? 'Clear' : `Select all (${selectableVisible.length})`}
					</button>
				)}
			</div>
			<div className={`flex items-center gap-2 shrink-0 ${isPhone ? 'w-full' : ''}`}>
				<button
					type="button"
					onClick={onClose}
					disabled={importing}
					data-import-footer-btn
					className={`${isPhone ? 'flex-1 justify-center ' : ''}inline-flex items-center px-3 py-2 sm:py-1.5 rounded-lg sm:rounded text-xs font-medium border transition-colors hover:bg-[var(--bg-hover-wash)] disabled:opacity-50`}
					style={{
						borderColor: theme.colors.border,
						color: theme.colors.textMain,
					}}
				>
					Cancel
				</button>
				<button
					type="button"
					onClick={() => void handleImport()}
					disabled={selectedCount === 0 || importing}
					data-import-footer-btn
					className={`${isPhone ? 'flex-1 justify-center ' : ''}inline-flex items-center gap-1.5 px-3.5 py-2 sm:py-1.5 rounded-lg sm:rounded text-xs font-semibold border transition-colors disabled:cursor-not-allowed`}
					style={
						selectedCount === 0 && !importing
							? {
									backgroundColor: `${theme.colors.textMain}0D`,
									borderColor: theme.colors.border,
									color: theme.colors.textDim,
								}
							: {
									backgroundColor: theme.colors.accent,
									borderColor: theme.colors.accent,
									color: theme.colors.accentForeground || '#ffffff',
								}
					}
				>
					{importing ? (
						<>
							<Loader2 className="w-3.5 h-3.5 animate-spin" />
							<span>Importing...</span>
						</>
					) : (
						<>
							<Download className="w-3.5 h-3.5" />
							<span>
								{selectedCount === 0
									? 'Import'
									: selectedCount === 1
										? 'Import 1 session'
										: `Import ${selectedCount} sessions`}
							</span>
						</>
					)}
				</button>
			</div>
		</div>
	);

	return (
		<Modal
			theme={theme}
			title="Import Recent Sessions"
			subtitle="Links external CLI sessions into Threads without moving files on disk."
			priority={MODAL_PRIORITIES.OMP_IMPORT_SESSIONS}
			onClose={onClose}
			onEscape={handleEscape}
			initialFocusRef={searchInputRef}
			width={780}
			scaleWidthWithFont={false}
			defaultSize={{ width: 780, height: 600 }}
			minSize={{ width: 560, height: 420 }}
			maxHeight="85vh"
			closeOnBackdropClick={true}
			contentClassName="p-4 flex flex-col flex-1 min-h-0 overflow-hidden"
			resizeKey="omp-import-sessions-modal"
			headerIcon={<Download className="w-4 h-4" style={{ color: theme.colors.accent }} />}
			footer={modalFooter}
		>
			<div className="flex-1 min-h-0 flex flex-col gap-3">
				{/* Lookback window controls */}
				<div className="flex items-center justify-between gap-2 shrink-0">
					<div
						className={
							isPhone
								? 'flex-1 grid grid-cols-6 p-0.5 rounded-lg border'
								: 'flex items-center gap-1.5 overflow-x-auto flex-nowrap sm:flex-wrap min-w-0 scrollbar-none py-0.5'
						}
						style={
							isPhone
								? { borderColor: theme.colors.border, backgroundColor: theme.colors.bgMain }
								: undefined
						}
					>
						<span
							className="hidden sm:inline-flex items-center gap-1 text-xs-plus mr-0.5 shrink-0"
							style={{ color: theme.colors.textDim }}
						>
							<Clock className="w-3.5 h-3.5" />
							Active in last
						</span>
						{WINDOW_PRESETS.map((preset) => {
							const active = sinceHours === preset.hours;
							return (
								<button
									key={preset.hours}
									type="button"
									onClick={() => applyPresetHours(preset.hours)}
									data-import-window-btn
									className={
										isPhone
											? 'py-1.5 rounded-md text-xs font-medium transition-colors text-center'
											: 'px-2.5 py-1.5 sm:px-2 sm:py-1 rounded text-xs font-medium border transition-colors shrink-0'
									}
									style={{
										borderColor: isPhone
											? 'transparent'
											: active
												? theme.colors.accent
												: theme.colors.border,
										backgroundColor: active ? `${theme.colors.accent}22` : 'transparent',
										color: active ? theme.colors.accent : theme.colors.textDim,
									}}
								>
									{preset.label}
								</button>
							);
						})}
						{!isPhone && (
							<div
								className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-xs"
								style={{
									borderColor: theme.colors.border,
									backgroundColor: theme.colors.bgMain,
								}}
								title="Custom lookback hours (1 to 720)"
							>
								<input
									type="number"
									min={1}
									max={720}
									value={customHoursInput}
									onChange={(e) => setCustomHoursInput(e.target.value)}
									onBlur={commitCustomHours}
									onKeyDown={(e) => {
										if (isImeComposing(e)) return;
										if (e.key === 'Enter') {
											e.preventDefault();
											commitCustomHours();
										}
									}}
									aria-label="Custom lookback hours"
									className="w-11 bg-transparent outline-none text-xs text-right tabular-nums"
									style={{ color: theme.colors.textMain }}
								/>
								<span style={{ color: theme.colors.textDim }}>hrs</span>
							</div>
						)}
					</div>
					<button
						type="button"
						onClick={() => void fetchSessions(sinceHours)}
						disabled={loading}
						data-import-refresh
						className={
							isPhone
								? 'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border transition-colors active:bg-[var(--studio-active,var(--bg-hover-wash))] disabled:opacity-50'
								: 'inline-flex items-center gap-1 px-2 py-1 rounded text-xs border transition-colors hover:bg-[var(--bg-hover-wash)] disabled:opacity-50'
						}
						style={{
							borderColor: theme.colors.border,
							color: theme.colors.textDim,
						}}
						aria-label="Refresh sessions"
						title="Rescan local session stores"
					>
						<RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
						{!isPhone && <span>Refresh</span>}
					</button>
				</div>

				{/* Search & bulk actions */}
				<div className="flex flex-wrap items-center gap-2 shrink-0">
					<div
						data-import-search-box
						className="flex-1 min-w-[200px] flex items-center gap-2 px-3 py-2 sm:py-1.5 rounded-lg sm:rounded border"
						style={{
							borderColor: theme.colors.border,
							backgroundColor: theme.colors.bgMain,
						}}
					>
						<Search
							className="w-4 h-4 sm:w-3.5 sm:h-3.5 shrink-0"
							style={{ color: theme.colors.textDim }}
						/>
						<input
							ref={searchInputRef}
							type="text"
							value={query}
							onChange={(e) => setQuery(e.target.value)}
							placeholder={
								isPhone ? 'Search sessions...' : 'Filter by title, prompt, folder, or CLI...'
							}
							className="flex-1 bg-transparent outline-none text-base sm:text-xs not-italic placeholder:not-italic"
							style={{ color: theme.colors.textMain }}
						/>
						{query && (
							<button
								type="button"
								onClick={() => {
									setQuery('');
									searchInputRef.current?.focus();
								}}
								aria-label="Clear search"
								className="p-0.5 rounded hover:bg-[var(--bg-hover-wash)] shrink-0"
								style={{ color: theme.colors.textDim }}
							>
								<X className="w-3.5 h-3.5" />
							</button>
						)}
					</div>
					{!isPhone && (
						<>
							<label
								className="inline-flex items-center gap-1.5 text-xs-plus cursor-pointer select-none px-1.5"
								style={{ color: theme.colors.textDim }}
							>
								<input
									type="checkbox"
									checked={hideImported}
									onChange={(e) => setHideImported(e.target.checked)}
									className="rounded"
									style={{
										accentColor: theme.colors.accent,
										colorScheme: theme.mode === 'light' ? 'light' : 'dark',
									}}
								/>
								<span>Hide imported</span>
							</label>
							<button
								type="button"
								onClick={toggleSelectAllVisible}
								disabled={selectableVisible.length === 0}
								className="px-2.5 py-1.5 rounded text-xs font-medium border transition-colors hover:bg-[var(--bg-hover-wash)] disabled:opacity-40"
								style={{
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
							>
								{allVisibleSelected ? 'Clear visible' : `Select all (${selectableVisible.length})`}
							</button>
						</>
					)}
				</div>

				{/* Provider filter pills (clean scrollable strip on phone; Hide imported stays on its own visible row) */}
				{providerCounts.length > 1 && (
					<div
						className={`flex items-center gap-2 shrink-0 py-0.5 ${
							isPhone ? 'flex-nowrap overflow-x-auto scrollbar-none' : 'flex-wrap'
						}`}
					>
						<button
							type="button"
							onClick={() => setProviderFilter('all')}
							data-import-filter-chip
							className="px-2.5 py-1 rounded-lg text-xs font-medium border transition-colors shrink-0"
							style={{
								borderColor: providerFilter === 'all' ? theme.colors.accent : theme.colors.border,
								backgroundColor:
									providerFilter === 'all' ? `${theme.colors.accent}20` : 'transparent',
								color: providerFilter === 'all' ? theme.colors.accent : theme.colors.textDim,
							}}
						>
							All ({visiblePoolCount})
						</button>
						{providerCounts.map(([provider, count]) => {
							const active = providerFilter === provider;
							return (
								<button
									key={provider}
									type="button"
									onClick={() => setProviderFilter(provider)}
									data-import-filter-chip
									className="px-2.5 py-1 rounded-lg text-xs font-medium border transition-colors shrink-0"
									style={{
										borderColor: active ? theme.colors.accent : theme.colors.border,
										backgroundColor: active ? `${theme.colors.accent}20` : 'transparent',
										color: active ? theme.colors.accent : theme.colors.textDim,
									}}
								>
									{getAgentDisplayName(provider as never)} ({count})
								</button>
							);
						})}
					</div>
				)}
				{isPhone && alreadyImportedCount > 0 && (
					<div className="flex items-center justify-between gap-2 shrink-0">
						<button
							type="button"
							onClick={() => setHideImported((prev) => !prev)}
							aria-pressed={hideImported}
							data-import-filter-chip
							className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium border transition-colors shrink-0"
							style={{
								borderColor: hideImported ? theme.colors.accent : theme.colors.border,
								backgroundColor: hideImported ? `${theme.colors.accent}20` : 'transparent',
								color: hideImported ? theme.colors.accent : theme.colors.textDim,
							}}
						>
							<span
								className="w-3.5 h-3.5 rounded flex items-center justify-center border shrink-0"
								style={{
									borderColor: hideImported ? theme.colors.accent : theme.colors.border,
									backgroundColor: hideImported ? theme.colors.accent : 'transparent',
									color: theme.colors.accentForeground || '#ffffff',
								}}
							>
								{hideImported && <Check className="w-2.5 h-2.5" />}
							</span>
							<span>Hide imported ({alreadyImportedCount})</span>
						</button>
					</div>
				)}

				{/* Session list */}
				<div
					className={
						isPhone
							? 'flex-1 min-h-0 overflow-y-auto -mx-4 border-t divide-y'
							: 'flex-1 min-h-0 overflow-y-auto rounded border divide-y'
					}
					style={{
						borderColor: theme.colors.border,
						backgroundColor: isPhone ? 'transparent' : theme.colors.bgMain,
					}}
				>
					{loading && candidates.length === 0 ? (
						<div
							className="h-full min-h-[180px] flex flex-col items-center justify-center gap-2 text-xs"
							style={{ color: theme.colors.textDim }}
						>
							<Loader2 className="w-5 h-5 animate-spin" style={{ color: theme.colors.accent }} />
							<span>Scanning recent CLI sessions across installed harnesses...</span>
						</div>
					) : error ? (
						<div
							role="alert"
							className="h-full min-h-[180px] flex flex-col items-center justify-center gap-3 p-6 text-xs text-center"
							style={{ color: theme.colors.error }}
						>
							<span className="max-w-md">{error}</span>
							<button
								type="button"
								onClick={() => void fetchSessions(sinceHours)}
								className="px-3 py-1.5 rounded text-xs font-medium border hover:bg-[var(--bg-hover-wash)]"
								style={{
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
							>
								Retry scan
							</button>
						</div>
					) : filtered.length === 0 ? (
						<div
							className="h-full min-h-[180px] flex flex-col items-center justify-center gap-2 p-6 text-xs text-center"
							style={{ color: theme.colors.textDim }}
						>
							<span>
								No matching sessions active in the last {formatWindowSummary(sinceHours)}.
							</span>
							<div className="flex items-center gap-2 flex-wrap justify-center">
								{(query.trim() || providerFilter !== 'all' || hideImported) && (
									<button
										type="button"
										onClick={() => {
											setQuery('');
											setProviderFilter('all');
											setHideImported(false);
										}}
										className="px-2.5 py-1 rounded text-xs font-medium border hover:bg-[var(--bg-hover-wash)]"
										style={{
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}}
									>
										Clear filters
									</button>
								)}
								{sinceHours < 168 && (
									<button
										type="button"
										onClick={() => applyPresetHours(sinceHours < 48 ? 48 : 24 * 7)}
										className="px-2.5 py-1 rounded border text-xs font-medium transition-colors hover:bg-[var(--bg-hover-wash)]"
										style={{
											borderColor: theme.colors.border,
											color: theme.colors.accent,
										}}
									>
										Expand to last {sinceHours < 48 ? '48h' : '7d'}
									</button>
								)}
							</div>
						</div>
					) : (
						filtered.map((item) => {
							const key = candidateKey(item);
							const existing = existingMatchByKey.get(key);
							const checked = !existing && selectedKeys.has(key);
							const showPreview =
								item.firstMessage &&
								item.firstMessage.toLowerCase() !== item.title.toLowerCase() &&
								!item.firstMessage.toLowerCase().startsWith(item.title.toLowerCase().slice(0, 32));

							return (
								<div
									key={key}
									role="button"
									tabIndex={0}
									onClick={() => (existing ? handleOpenExisting(item) : toggleOne(item))}
									onKeyDown={(e) => {
										if (isImeComposing(e)) return;
										if (e.key === ' ' || e.key === 'Enter') {
											e.preventDefault();
											if (existing) handleOpenExisting(item);
											else toggleOne(item);
										}
									}}
									className="w-full flex items-start gap-3 px-3 py-2.5 text-left transition-colors cursor-pointer hover:bg-[var(--bg-hover-wash)] focus:outline-none focus:bg-[var(--bg-hover-wash)]"
									style={{
										borderColor: theme.colors.border,
										backgroundColor: checked ? `${theme.colors.accent}12` : 'transparent',
									}}
								>
									{/* Checkbox or already-imported status icon */}
									<div className="pt-0.5 shrink-0">
										{existing ? (
											<span
												className="w-5 h-5 sm:w-4 sm:h-4 flex items-center justify-center"
												style={{ color: theme.colors.textDim }}
												title="Already imported in Maestro"
											>
												<CheckCircle2 className="w-4 h-4 opacity-70" />
											</span>
										) : (
											<span
												className="w-5 h-5 sm:w-4 sm:h-4 rounded flex items-center justify-center border transition-colors"
												style={{
													borderColor: checked ? theme.colors.accent : theme.colors.border,
													backgroundColor: checked ? theme.colors.accent : 'transparent',
													color: theme.colors.accentForeground || '#ffffff',
												}}
											>
												{checked && <Check className="w-3 h-3" />}
											</span>
										)}
									</div>

									{/* Main metadata */}
									<div className="flex-1 min-w-0">
										<div className="flex items-start gap-2 min-w-0">
											{!isPhone && (
												<span
													className="px-1.5 py-0.5 rounded text-xs-plus font-medium shrink-0"
													style={{
														backgroundColor: `${theme.colors.accent}18`,
														color: theme.colors.accent,
													}}
												>
													{getAgentDisplayName(item.provider as never)}
												</span>
											)}
											<span
												className={
													isPhone
														? 'text-sm font-medium leading-snug line-clamp-2 flex-1'
														: 'text-xs font-medium truncate'
												}
												style={{ color: theme.colors.textMain }}
											>
												{cleanSessionTitle(item.title)}
											</span>
											{existing && (
												<span
													className="px-1.5 py-0.5 rounded text-2xs font-medium shrink-0"
													style={{
														backgroundColor: `${theme.colors.textDim}1E`,
														color: theme.colors.textDim,
													}}
												>
													Imported
												</span>
											)}
										</div>
										{showPreview && (
											<p
												className="text-xs-plus truncate mt-0.5"
												style={{ color: theme.colors.textDim }}
											>
												{item.firstMessage}
											</p>
										)}
										<div
											className="flex items-center gap-1.5 mt-1 text-xs-plus min-w-0"
											style={{ color: theme.colors.textDim }}
										>
											{isPhone && (
												<>
													<span
														className="font-medium shrink-0"
														style={{ color: theme.colors.textDim }}
													>
														{getAgentDisplayName(item.provider as never)}
													</span>
													<span className="shrink-0 opacity-60">·</span>
												</>
											)}
											<span
												className="inline-flex items-center gap-1 min-w-0 truncate font-mono"
												title={item.cwd}
											>
												{!isPhone && <Folder className="w-3 h-3 shrink-0 opacity-75" />}
												<span className="truncate">{compactPath(item.cwd, isPhone ? 1 : 3)}</span>
											</span>
											<span className="shrink-0 opacity-60">·</span>
											<span className="shrink-0 tabular-nums">
												{item.messageCount.toLocaleString()}{' '}
												{item.messageCount === 1 ? 'msg' : 'msgs'}
											</span>
										</div>
									</div>

									{/* Right side age + open action */}
									<div className="flex flex-col items-end gap-1 shrink-0 pt-0.5">
										<span
											className="text-xs-plus tabular-nums"
											style={{ color: theme.colors.textDim }}
											title={new Date(item.modifiedAt).toLocaleString()}
										>
											{formatRelativeAge(item.modifiedAt, scannedAt)}
										</span>
										{existing && (
											<button
												type="button"
												data-import-open-btn
												onClick={(e) => {
													e.stopPropagation();
													handleOpenExisting(item);
												}}
												className="inline-flex items-center gap-1 text-xs-plus font-medium hover:underline"
												style={{ color: theme.colors.accent }}
											>
												<span>Open</span>
												<ExternalLink className="w-3 h-3" />
											</button>
										)}
									</div>
								</div>
							);
						})
					)}
				</div>
			</div>
		</Modal>
	);
}
