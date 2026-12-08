import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Star, Terminal } from 'lucide-react';
import type { Session, Theme, ToolType } from '../../../types';
import { getAgentDisplayName } from '../../../../shared/agentMetadata';
import { elevatedSurfaceStyle } from '../../../utils/elevatedSurface';
import { useAgentStore } from '../../../stores/agentStore';
import { useStudioThreadsStore } from '../../../stores/studioThreadsStore';
import { switchSessionProviderInline } from '../../../services/studioProviderSwitch';
import { resolveDefaultConversationProvider } from '../../../utils/studioThreads';
import { selectStudioEnabled, useSettingsStore } from '../../../stores/settingsStore';

interface ProviderPickerPillProps {
	theme: Theme;
	session?: Session;
	isTerminalMode: boolean;
	/** Close sibling model/effort menus when this popover opens. */
	onMenuOpen?: () => void;
}

/**
 * Inline CLI / provider switcher right in the composer toolbar.
 *
 * Works on both lightweight single conversations and long-lasting agents:
 * - Before first send: switches CLI immediately and refreshes available models.
 * - Mid-thread: parks the current CLI's native session, resumes a parked target
 *   session if one exists, or hands off compact prior-turn context seamlessly.
 * - Lets you star any installed CLI as your default for 1-click new threads.
 */
export const ProviderPickerPill = memo(function ProviderPickerPill({
	theme,
	session,
	isTerminalMode,
	onMenuOpen,
}: ProviderPickerPillProps) {
	const [open, setOpen] = useState(false);
	const [highlightedIndex, setHighlightedIndex] = useState(0);
	const containerRef = useRef<HTMLDivElement>(null);

	const studio = useSettingsStore(selectStudioEnabled);
	const availableAgents = useAgentStore((s) => s.availableAgents);
	const agentsDetected = useAgentStore((s) => s.agentsDetected);
	const refreshAgents = useAgentStore((s) => s.refreshAgents);
	const savedDefaultCli = useStudioThreadsStore((s) => s.defaultCli);
	const setDefaultCli = useStudioThreadsStore((s) => s.setDefaultCli);

	// Hide in terminal mode, on terminal-only agents, or on hosted mirrors (provider swap is local).
	const visible =
		!isTerminalMode && !!session && session.toolType !== 'terminal' && !session.liftedTo;

	// Trigger agent detection lazily once when rendered or opened.
	useEffect(() => {
		if (!visible || agentsDetected) return;
		void refreshAgents().catch(() => {});
	}, [visible, agentsDetected, refreshAgents]);

	// Close on outside pointer down or Escape.
	useEffect(() => {
		if (!open) return;
		const onPointerDown = (e: MouseEvent) => {
			if (!containerRef.current?.contains(e.target as Node)) setOpen(false);
		};
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === 'Escape') {
				e.stopPropagation();
				setOpen(false);
			}
		};
		document.addEventListener('mousedown', onPointerDown);
		document.addEventListener('keydown', onKeyDown, true);
		return () => {
			document.removeEventListener('mousedown', onPointerDown);
			document.removeEventListener('keydown', onKeyDown, true);
		};
	}, [open]);

	const activeTab = useMemo(() => {
		if (!session) return undefined;
		return session.aiTabs.find((t) => t.id === session.activeTabId) ?? session.aiTabs[0];
	}, [session]);

	const isBusy =
		!!session &&
		(session.state === 'busy' ||
			session.state === 'connecting' ||
			session.aiTabs.some((t) => t.state === 'busy'));

	const hasPriorTurns = !!activeTab?.logs.some(
		(entry) =>
			(entry.source === 'user' || entry.source === 'stdout' || entry.source === 'ai') &&
			entry.text.trim().length > 0
	);

	const providerChoices = useMemo(() => {
		const installed = availableAgents
			.filter((a) => a.available && a.id !== 'terminal' && !a.id.startsWith('__'))
			.map((a) => a.id as ToolType);
		const deduped = new Set<ToolType>(installed);
		if (session && session.toolType !== 'terminal') {
			deduped.add(session.toolType);
		}
		return [...deduped];
	}, [availableAgents, session]);

	const effectiveDefaultCli = useMemo(
		() => resolveDefaultConversationProvider(savedDefaultCli, availableAgents),
		[savedDefaultCli, availableAgents]
	);

	const handleSelect = useCallback(
		(destination: ToolType) => {
			if (!session) return;
			setOpen(false);
			if (destination === session.toolType) return;
			switchSessionProviderInline(session.id, destination);
		},
		[session]
	);

	const handleTriggerKeyDown = useCallback(
		(e: React.KeyboardEvent) => {
			if (!open) {
				if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
					e.preventDefault();
					if (!isBusy) {
						onMenuOpen?.();
						setOpen(true);
					}
				}
				return;
			}
			if (e.key === 'ArrowDown') {
				e.preventDefault();
				setHighlightedIndex((idx) => (idx + 1) % Math.max(providerChoices.length, 1));
			} else if (e.key === 'ArrowUp') {
				e.preventDefault();
				setHighlightedIndex(
					(idx) =>
						(idx - 1 + Math.max(providerChoices.length, 1)) % Math.max(providerChoices.length, 1)
				);
			} else if (e.key === 'Enter') {
				e.preventDefault();
				const target = providerChoices[highlightedIndex];
				if (target) handleSelect(target);
			}
		},
		[open, isBusy, onMenuOpen, providerChoices, highlightedIndex, handleSelect]
	);

	if (!visible || !session) return null;

	const currentLabel = getAgentDisplayName(session.toolType);

	return (
		<div className="relative" ref={containerRef} data-tour="provider-selector">
			<button
				type="button"
				disabled={isBusy}
				onClick={() => {
					if (isBusy) return;
					if (!open) {
						onMenuOpen?.();
						const idx = providerChoices.indexOf(session.toolType);
						setHighlightedIndex(idx >= 0 ? idx : 0);
					}
					setOpen((v) => !v);
				}}
				onKeyDown={handleTriggerKeyDown}
				aria-haspopup="menu"
				aria-expanded={open}
				aria-label={`CLI provider: ${currentLabel}`}
				title={
					isBusy
						? 'Wait for the current reply to finish before switching CLIs'
						: `Switch CLI (${currentLabel})`
				}
				className={`flex items-center gap-1 text-2xs px-2 py-1 rounded-full transition-all ${
					isBusy ? 'opacity-40 cursor-not-allowed' : 'cursor-pointer opacity-75 hover:opacity-100'
				}`}
				style={
					studio
						? {
								color: theme.colors.textDim,
								backgroundColor: 'transparent',
								border: '1px solid transparent',
							}
						: {
								backgroundColor: `${theme.colors.accent}10`,
								color: theme.colors.accent,
								border: `1px solid ${theme.colors.accent}25`,
							}
				}
			>
				<Terminal className="w-3 h-3 shrink-0" />
				<span className="truncate max-w-[120px]">{currentLabel}</span>
				<ChevronDown className="w-3 h-3 shrink-0 opacity-60" />
			</button>

			{open && (
				<div
					role="menu"
					aria-label="Choose CLI provider"
					data-studio-provider-menu
					className="absolute bottom-full left-0 mb-1.5 rounded-lg z-50 min-w-[236px] py-1 overflow-hidden"
					style={{ ...elevatedSurfaceStyle(theme) }}
				>
					<div
						data-studio-menu-muted
						className="px-3 py-1.5 text-xs-plus font-medium flex items-center justify-between border-b"
						style={{ color: theme.colors.textDim, borderColor: theme.colors.border }}
					>
						<span>CLI provider</span>
						{!agentsDetected && <span className="opacity-70">Scanning…</span>}
					</div>
					<div className="max-h-60 overflow-y-auto scrollbar-thin py-0.5">
						{providerChoices.map((providerId, index) => {
							const isCurrent = providerId === session.toolType;
							const isDefault = providerId === effectiveDefaultCli;
							const hasParked = !!activeTab?.providerSessions?.[providerId]?.agentSessionId;
							const isHighlighted = index === highlightedIndex;
							return (
								<div
									key={providerId}
									role="menuitemradio"
									aria-checked={isCurrent}
									tabIndex={-1}
									onMouseEnter={() => setHighlightedIndex(index)}
									onClick={() => handleSelect(providerId)}
									data-provider-option={providerId}
									className="group px-2.5 py-1.5 mx-1 rounded-md flex items-center gap-2 text-xs cursor-pointer transition-colors"
									style={{
										color: isCurrent ? theme.colors.accent : theme.colors.textMain,
										backgroundColor: isHighlighted ? `${theme.colors.textMain}12` : undefined,
									}}
								>
									<span className="w-3.5 h-3.5 flex items-center justify-center shrink-0">
										{isCurrent && <Check className="w-3.5 h-3.5" />}
									</span>
									<span className="flex-1 truncate font-medium">
										{getAgentDisplayName(providerId)}
									</span>
									{hasParked && !isCurrent && (
										<span
											className="text-2xs px-1.5 py-0.5 rounded-full shrink-0"
											style={{
												color: theme.colors.accent,
												backgroundColor: `${theme.colors.accent}18`,
											}}
										>
											Resume
										</span>
									)}
									<button
										type="button"
										onClick={(e) => {
											e.stopPropagation();
											setDefaultCli(providerId);
										}}
										title={
											isDefault
												? 'Default CLI for new threads'
												: `Set ${getAgentDisplayName(providerId)} as default CLI`
										}
										aria-label={
											isDefault
												? `${getAgentDisplayName(providerId)} is default CLI`
												: `Set ${getAgentDisplayName(providerId)} as default CLI`
										}
										className={`p-0.5 rounded transition-opacity shrink-0 ${
											isDefault
												? 'opacity-100'
												: 'opacity-0 group-hover:opacity-65 hover:!opacity-100'
										}`}
										style={{ color: isDefault ? theme.colors.accent : theme.colors.textDim }}
									>
										<Star className="w-3 h-3" fill={isDefault ? theme.colors.accent : 'none'} />
									</button>
								</div>
							);
						})}
					</div>
					{hasPriorTurns && (
						<div
							data-studio-menu-muted
							className="px-3 py-1.5 text-xs-plus leading-snug border-t"
							style={{ color: theme.colors.textDim, borderColor: theme.colors.border }}
						>
							Mid-thread switches park this CLI session and hand off recent context.
						</div>
					)}
				</div>
			)}
		</div>
	);
});
