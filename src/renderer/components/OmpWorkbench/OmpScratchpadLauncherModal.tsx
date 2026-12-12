import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Folder, FolderGit2, FolderOpen, Home, Sparkles } from 'lucide-react';
import type { Theme, ToolType } from '../../types';
import type { OmpScratchpadFolderCandidate } from '../../../shared/ompWorkbench';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import {
	isBridgeTransportReady,
	WEB_BRIDGE_STATE_EVENT,
	withBridgeReadRecovery,
} from '../../../shared/bridgeError';
import { Modal } from '../ui/Modal';
import { isImeComposing } from '../../utils/ime';
import { createScratchpadThread } from '../../services/ompScratchpad';
import { useOmpWorkbenchStore } from '../../stores/ompWorkbenchStore';
import { useAgentStore } from '../../stores/agentStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';

interface OmpScratchpadLauncherModalProps {
	theme: Theme;
	isOpen: boolean;
	currentCwd?: string;
	defaultToolType?: ToolType;
	onClose: () => void;
}

const CATEGORY_LABELS: Record<OmpScratchpadFolderCandidate['category'], string> = {
	current: 'Current',
	recent: 'Recent',
	workspace: 'Workspace',
	home: 'Home',
	temp: 'Temp',
};

/**
 * Zero-typing fuzzy folder picker for `New Scratchpad Thread` (`Alt+Meta+N`).
 * Lists current folder, recent Maestro folders, ~/Software (and other workspace
 * roots + direct repos), Home, and Temp. Up/Down + Enter launches immediately.
 */
export function OmpScratchpadLauncherModal({
	theme,
	isOpen,
	currentCwd,
	defaultToolType,
	onClose,
}: OmpScratchpadLauncherModalProps) {
	const availableAgents = useAgentStore((s) => s.availableAgents);
	const [candidates, setCandidates] = useState<OmpScratchpadFolderCandidate[]>([]);
	const [query, setQuery] = useState('');
	const [selectedIndex, setSelectedIndex] = useState(0);
	const [selectedProvider, setSelectedProvider] = useState<ToolType | undefined>(defaultToolType);
	const [loading, setLoading] = useState(false);
	const inputRef = useRef<HTMLInputElement>(null);
	const rowRefs = useRef<Array<HTMLButtonElement | null>>([]);
	const scratchpadShortcut = useSettingsStore((s) => s.shortcuts.newScratchpadThread);
	const isPhone = usePhoneLayout();

	const installedHarnesses = useMemo(
		() => availableAgents.filter((a) => a.available && a.id !== 'terminal' && !a.hidden),
		[availableAgents]
	);

	useEffect(() => {
		if (!isOpen) return;
		setQuery('');
		setSelectedIndex(0);
		setSelectedProvider(
			defaultToolType && defaultToolType !== 'terminal'
				? defaultToolType
				: (installedHarnesses[0]?.id as ToolType | undefined)
		);
		setLoading(true);
		const controller = new AbortController();
		let failed = false;
		const fetchFolders = () => {
			setLoading(true);
			void withBridgeReadRecovery(
				() =>
					window.maestro?.ompWorkbench?.listScratchpadFolders({ currentCwd }) ??
					Promise.resolve([]),
				{ signal: controller.signal }
			)
				.then((items) => {
					if (!controller.signal.aborted) {
						failed = false;
						setCandidates(items ?? []);
					}
				})
				.catch(() => {
					if (!controller.signal.aborted) {
						failed = true;
						setCandidates([]);
					}
				})
				.finally(() => {
					if (!controller.signal.aborted) setLoading(false);
				});
		};
		fetchFolders();
		const onBridgeState = () => {
			if (failed && isBridgeTransportReady()) {
				fetchFolders();
			}
		};
		window.addEventListener(WEB_BRIDGE_STATE_EVENT, onBridgeState);
		return () => {
			controller.abort();
			window.removeEventListener(WEB_BRIDGE_STATE_EVENT, onBridgeState);
		};
	}, [isOpen, currentCwd]);

	const filtered = useMemo(() => {
		const q = query.trim().toLowerCase();
		if (!q) return candidates;
		const tokens = q.split(/\s+/).filter(Boolean);
		return candidates.filter((item) => {
			const hay = `${item.label} ${item.path} ${item.category}`.toLowerCase();
			return tokens.every((tok) => hay.includes(tok));
		});
	}, [candidates, query]);

	useEffect(() => {
		setSelectedIndex(0);
	}, [query]);

	const safeIndex = Math.min(Math.max(0, selectedIndex), Math.max(0, filtered.length - 1));

	useEffect(() => {
		if (!isOpen) return;
		rowRefs.current[safeIndex]?.scrollIntoView({ block: 'nearest' });
	}, [isOpen, safeIndex]);

	const launchPath = (targetPath: string) => {
		onClose();
		void createScratchpadThread(targetPath, selectedProvider);
	};

	const handleBrowseFolder = async () => {
		try {
			const picked = await window.maestro?.dialog?.selectFolder();
			if (picked) {
				launchPath(picked);
			}
		} catch {
			// User cancelled folder dialog
		}
	};

	const handleKeyDown = (e: React.KeyboardEvent) => {
		if (isImeComposing(e)) return;
		if (e.key === 'ArrowDown' && filtered.length > 0) {
			e.preventDefault();
			setSelectedIndex((prev) => Math.min(filtered.length - 1, prev + 1));
		} else if (e.key === 'ArrowUp' && filtered.length > 0) {
			e.preventDefault();
			setSelectedIndex((prev) => Math.max(0, prev - 1));
		} else if (e.key === 'Enter') {
			e.preventDefault();
			const selected = filtered[safeIndex];
			if (selected) {
				launchPath(selected.path);
			} else if (query.trim()) {
				launchPath(query.trim());
			}
		}
	};

	if (!isOpen) return null;

	const shortcutLabel = scratchpadShortcut?.keys?.length
		? formatShortcutKeys(scratchpadShortcut.keys)
		: '';

	const handleEscape = () => {
		if (query.trim()) {
			setQuery('');
			return;
		}
		onClose();
	};

	const modalFooter = (
		<div
			className="w-full flex items-center justify-between gap-2 text-xs-plus select-none"
			style={{ color: theme.colors.textDim }}
		>
			{!isPhone && <span className="whitespace-nowrap truncate">↑↓ · Enter · Esc</span>}
			<div className={`flex items-center gap-3 shrink-0 ${isPhone ? 'w-full justify-center' : ''}`}>
				<button
					type="button"
					onClick={() => {
						onClose();
						useOmpWorkbenchStore.getState().setImportSessionsOpen(true);
					}}
					className={`${isPhone ? 'min-h-[40px] px-4 rounded-lg text-sm' : 'hover:underline'} font-medium`}
					style={{
						color: theme.colors.accent,
						backgroundColor: isPhone ? `${theme.colors.accent}18` : 'transparent',
					}}
				>
					Import recent sessions...
				</button>
				{!isPhone && shortcutLabel && <span>Shortcut: {shortcutLabel}</span>}
			</div>
		</div>
	);

	return (
		<Modal
			theme={theme}
			title="New Scratchpad Thread"
			subtitle={
				isPhone
					? undefined
					: 'Pick a CLI and folder without typing a path. Opens an isolated thread immediately.'
			}
			priority={MODAL_PRIORITIES.OMP_SCRATCHPAD_LAUNCHER}
			onClose={onClose}
			onEscape={handleEscape}
			initialFocusRef={inputRef}
			headerIcon={<Sparkles className="w-4 h-4" style={{ color: theme.colors.accent }} />}
			width={680}
			scaleWidthWithFont={false}
			defaultSize={{ width: 680, height: 540 }}
			minSize={{ width: 480, height: 360 }}
			maxHeight="82vh"
			closeOnBackdropClick={true}
			contentClassName="p-4 flex flex-col flex-1 min-h-0 overflow-hidden"
			footer={modalFooter}
			resizeKey="omp-scratchpad-launcher"
		>
			<div className="select-none flex flex-col gap-3 flex-1 min-h-0" onKeyDown={handleKeyDown}>
				{installedHarnesses.length > 1 && (
					<div className="flex items-center gap-1.5 flex-wrap shrink-0 py-0.5">
						<span className="text-xs mr-1 shrink-0" style={{ color: theme.colors.textDim }}>
							CLI:
						</span>
						{installedHarnesses.map((agent) => {
							const active = selectedProvider === agent.id;
							return (
								<button
									key={agent.id}
									type="button"
									onClick={() => setSelectedProvider(agent.id as ToolType)}
									className="px-2.5 py-1 sm:px-2 sm:py-0.5 rounded text-xs font-medium transition-colors cursor-pointer shrink-0"
									style={{
										backgroundColor: active
											? `${theme.colors.accent}24`
											: `${theme.colors.border}40`,
										color: active ? theme.colors.accent : theme.colors.textMain,
										border: `1px solid ${active ? theme.colors.accent : 'transparent'}`,
									}}
								>
									{agent.name}
								</button>
							);
						})}
					</div>
				)}
				<div className="flex items-center gap-2 shrink-0">
					<input
						ref={inputRef}
						type="text"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder={isPhone ? 'Filter folders...' : 'Filter folders or paste a path...'}
						className="flex-1 px-3 py-2 rounded-lg sm:rounded text-base sm:text-xs not-italic placeholder:not-italic outline-none select-text"
						style={{
							backgroundColor: theme.colors.bgMain,
							color: theme.colors.textMain,
							border: `1px solid ${theme.colors.border}`,
						}}
					/>
					<button
						type="button"
						onClick={() => void handleBrowseFolder()}
						className="px-2.5 py-2 rounded text-xs font-medium flex items-center gap-1.5 shrink-0 hover:bg-[var(--bg-hover-wash)]"
						style={{
							color: theme.colors.textMain,
							border: `1px solid ${theme.colors.border}`,
						}}
					>
						<FolderOpen className="w-3.5 h-3.5" />
						Browse...
					</button>
				</div>

				<div
					className="flex-1 min-h-0 rounded-lg border divide-y overflow-y-auto"
					style={{
						borderColor: theme.colors.border,
						backgroundColor: theme.colors.bgMain,
					}}
				>
					{loading && filtered.length === 0 ? (
						<div className="p-6 text-center text-xs" style={{ color: theme.colors.textDim }}>
							Scanning workspace folders...
						</div>
					) : filtered.length === 0 ? (
						<div className="p-6 text-center text-xs" style={{ color: theme.colors.textDim }}>
							{query.trim()
								? `No matching folders. Press Enter to use "${query.trim()}" or click Browse.`
								: 'No workspace folders found yet. Click Browse to pick any folder.'}
						</div>
					) : (
						filtered.map((item, idx) => {
							const isSelected = idx === safeIndex;
							return (
								<button
									key={item.path}
									ref={(el) => {
										rowRefs.current[idx] = el;
									}}
									type="button"
									onClick={() => launchPath(item.path)}
									onMouseEnter={() => setSelectedIndex(idx)}
									className="w-full text-left px-3 py-2 flex items-center justify-between gap-3 transition-colors cursor-pointer"
									style={{
										backgroundColor: isSelected ? `${theme.colors.accent}1c` : 'transparent',
										borderColor: theme.colors.border,
									}}
								>
									<div className="flex items-center gap-2.5 min-w-0 flex-1">
										{item.category === 'home' ? (
											<Home
												className="w-3.5 h-3.5 shrink-0"
												style={{ color: theme.colors.accent }}
											/>
										) : item.isGitRepo ? (
											<FolderGit2
												className="w-3.5 h-3.5 shrink-0"
												style={{ color: theme.colors.success }}
											/>
										) : (
											<Folder
												className="w-3.5 h-3.5 shrink-0"
												style={{ color: theme.colors.textDim }}
											/>
										)}
										<div className="min-w-0 flex-1">
											<div
												className="text-xs font-medium truncate"
												style={{ color: theme.colors.textMain }}
											>
												{item.label}
											</div>
											<div
												className="text-xs-plus font-mono truncate select-text"
												style={{ color: theme.colors.textDim }}
											>
												{item.path}
											</div>
										</div>
									</div>

									<span
										className="text-2xs px-1.5 py-0.5 rounded uppercase shrink-0"
										style={{
											backgroundColor: `${theme.colors.border}55`,
											color: theme.colors.textDim,
										}}
									>
										{CATEGORY_LABELS[item.category]}
									</span>
								</button>
							);
						})
					)}
				</div>
			</div>
		</Modal>
	);
}
