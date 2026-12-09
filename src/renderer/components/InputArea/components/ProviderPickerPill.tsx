import {
	memo,
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
	type ReactNode,
	type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Star, Terminal } from 'lucide-react';
import type { AgentConfig, Session, Theme, ToolType } from '../../../types';
import { getAgentDisplayName, PICKABLE_AGENT_IDS } from '../../../../shared/agentMetadata';
import { elevatedSurfaceStyle } from '../../../utils/elevatedSurface';
import { useAgentStore } from '../../../stores/agentStore';
import { useStudioThreadsStore } from '../../../stores/studioThreadsStore';
import {
	detectAgentsForSshRemote,
	inlineProviderSwitchBlocker,
	providerExecutionLocationKey,
	switchSessionProviderInline,
} from '../../../services/studioProviderSwitch';
import { resolveDefaultConversationProvider } from '../../../utils/studioThreads';
import { selectStudioEnabled, useSettingsStore } from '../../../stores/settingsStore';
import { useEventListener } from '../../../hooks/utils/useEventListener';
import { useAnchoredMenuPosition } from '../../../hooks/ui/useAnchoredMenuPosition';
import { logger } from '../../../utils/logger';

function ProviderMenuPortal({
	id,
	theme,
	anchorRef,
	menuRef,
	contentKey,
	children,
}: {
	id: string;
	theme: Theme;
	anchorRef: RefObject<HTMLButtonElement>;
	menuRef: RefObject<HTMLDivElement>;
	contentKey: number;
	children: ReactNode;
}) {
	const { left, top, maxHeight, ready } = useAnchoredMenuPosition(menuRef, anchorRef, {
		placement: 'above',
		align: 'start',
		gap: 6,
		contentKey,
	});
	return createPortal(
		<div
			ref={menuRef}
			id={id}
			role="menu"
			aria-label="Choose CLI provider"
			data-studio-provider-menu
			className="fixed rounded-lg z-[100] min-w-[244px] py-1 overflow-hidden flex flex-col"
			style={{
				left,
				top,
				maxHeight: Number.isFinite(maxHeight) ? maxHeight : undefined,
				opacity: ready ? 1 : 0,
				...elevatedSurfaceStyle(theme),
			}}
		>
			{children}
		</div>,
		document.body
	);
}

interface ProviderPickerPillProps {
	theme: Theme;
	session?: Session;
	isTerminalMode: boolean;
	/** Close sibling model/effort menus when this popover opens. */
	onMenuOpen?: () => void;
}

/**
 * Studio inline CLI / provider switcher right in the composer toolbar.
 *
 * Strictly Studio-only and local-only (SSH/hosted agents keep their remote
 * configuration flow). Works on both single conversations and long-lasting agents:
 * - Before first send: switches CLI immediately and refreshes available models.
 * - Mid-thread: parks every tab's outgoing CLI session, resumes parked target
 *   sessions, and hands off unseen prior-turn context via `pendingProviderHandoff`.
 * - Lets you star any installed CLI as your default for new threads.
 */
export const ProviderPickerPill = memo(function ProviderPickerPill({
	theme,
	session,
	isTerminalMode,
	onMenuOpen,
}: ProviderPickerPillProps) {
	const [open, setOpen] = useState(false);
	const [highlightedIndex, setHighlightedIndex] = useState(0);
	const [remoteInventory, setRemoteInventory] = useState<{
		key: string;
		agents: AgentConfig[];
	} | null>(null);
	const containerRef = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const menuRef = useRef<HTMLDivElement>(null);
	const menuId = useId();

	const studio = useSettingsStore(selectStudioEnabled);
	const availableAgents = useAgentStore((s) => s.availableAgents);
	const agentsDetected = useAgentStore((s) => s.agentsDetected);
	const refreshAgents = useAgentStore((s) => s.refreshAgents);
	const savedDefaultCli = useStudioThreadsStore((s) => s.defaultCli);
	const setDefaultCli = useStudioThreadsStore((s) => s.setDefaultCli);

	// Studio-only AI control (consistent across local, SSH, and hosted modes).
	const visible = studio && !isTerminalMode && !!session && session.toolType !== 'terminal';
	const executionLocationKey = providerExecutionLocationKey(session);

	useEffect(() => {
		if (!visible || executionLocationKey === 'none') {
			setRemoteInventory(null);
			return;
		}
		if (!executionLocationKey.startsWith('ssh:')) {
			setRemoteInventory(null);
			if (!agentsDetected) {
				void refreshAgents().catch((error) => {
					logger.warn('[ProviderPickerPill] Failed to refresh detected CLIs', undefined, { error });
				});
			}
			return;
		}
		const targetRemoteId = executionLocationKey.slice('ssh:'.length);
		let cancelled = false;
		void detectAgentsForSshRemote(targetRemoteId)
			.then((detected) => {
				if (cancelled) return;
				setRemoteInventory({ key: executionLocationKey, agents: detected });
			})
			.catch((error) => {
				logger.warn('[ProviderPickerPill] Failed to refresh detected CLIs', undefined, { error });
			});
		return () => {
			cancelled = true;
		};
	}, [visible, executionLocationKey, agentsDetected, refreshAgents]);

	useEventListener(
		'mousedown',
		(e) => {
			const target = e.target as Node;
			if (containerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
			setOpen(false);
		},
		{ target: document, enabled: open }
	);
	useEventListener(
		'keydown',
		(e) => {
			if ((e as KeyboardEvent).key === 'Escape') {
				e.stopPropagation();
				setOpen(false);
				triggerRef.current?.focus();
			}
		},
		{ target: document, enabled: open, capture: true }
	);

	const activeTab = useMemo(() => {
		if (!session) return undefined;
		return session.aiTabs.find((t) => t.id === session.activeTabId) ?? session.aiTabs[0];
	}, [session]);

	const visibleTabCount = useMemo(
		() => (session ? session.aiTabs.filter((t) => !t.hidden).length : 0),
		[session]
	);

	const switchBlocker = useMemo(() => inlineProviderSwitchBlocker(session), [session]);
	const isDisabled = switchBlocker !== null;

	const hasPriorTurns = !!session?.aiTabs.some((tab) =>
		tab.logs.some(
			(entry) =>
				(entry.source === 'user' || entry.source === 'stdout' || entry.source === 'ai') &&
				entry.text.trim().length > 0
		)
	);

	// Never expose local or another SSH host's inventory while this host's scan
	// is still pending; retain only the session's current provider until ready.
	const effectiveAgents = executionLocationKey.startsWith('ssh:')
		? remoteInventory?.key === executionLocationKey
			? remoteInventory.agents
			: []
		: availableAgents;
	const providerChoices = useMemo(() => {
		const pickableSet = new Set<string>(PICKABLE_AGENT_IDS);
		const installed = effectiveAgents
			.filter(
				(a) =>
					a.available &&
					a.id !== 'terminal' &&
					!a.id.startsWith('__') &&
					(pickableSet.has(a.id) || a.id === session?.toolType)
			)
			.map((a) => a.id as ToolType);
		const deduped = new Set<ToolType>(installed);
		if (session && session.toolType !== 'terminal') {
			deduped.add(session.toolType);
		}
		return [...deduped];
	}, [effectiveAgents, session]);

	const effectiveDefaultCli = useMemo(
		() => resolveDefaultConversationProvider(savedDefaultCli, effectiveAgents, agentsDetected),
		[savedDefaultCli, effectiveAgents, agentsDetected]
	);

	const handleSelect = useCallback(
		(destination: ToolType) => {
			if (!session) return;
			setOpen(false);
			triggerRef.current?.focus();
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
					if (!isDisabled && session) {
						onMenuOpen?.();
						const idx = providerChoices.indexOf(session.toolType);
						setHighlightedIndex(idx >= 0 ? idx : 0);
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
			} else if (e.key === 'Enter' || e.key === ' ') {
				e.preventDefault();
				const target = providerChoices[highlightedIndex];
				if (target) handleSelect(target);
			}
		},
		[open, isDisabled, session, onMenuOpen, providerChoices, highlightedIndex, handleSelect]
	);

	if (!visible || !session) return null;

	const currentLabel = getAgentDisplayName(session.toolType);
	const activeOptionId =
		open && providerChoices[highlightedIndex]
			? `${menuId}-opt-${providerChoices[highlightedIndex]}`
			: undefined;

	return (
		<div className="relative" ref={containerRef} data-tour="provider-selector">
			<button
				ref={triggerRef}
				type="button"
				disabled={isDisabled}
				onClick={() => {
					if (isDisabled) return;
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
				aria-controls={open ? menuId : undefined}
				aria-activedescendant={activeOptionId}
				aria-label={`CLI provider: ${currentLabel}`}
				title={switchBlocker ?? `Switch CLI (${currentLabel})`}
				className={`flex items-center gap-1 text-2xs px-2 py-1 rounded-full transition-all ${
					isDisabled
						? 'opacity-40 cursor-not-allowed'
						: 'cursor-pointer opacity-75 hover:opacity-100'
				}`}
				style={{
					color: theme.colors.textDim,
					backgroundColor: 'transparent',
					border: '1px solid transparent',
				}}
			>
				<Terminal className="w-3 h-3 shrink-0" />
				<span className="truncate max-w-[120px]">{currentLabel}</span>
				<ChevronDown className="w-3 h-3 shrink-0 opacity-60" />
			</button>

			{open && (
				<ProviderMenuPortal
					id={menuId}
					theme={theme}
					anchorRef={triggerRef}
					menuRef={menuRef}
					contentKey={providerChoices.length}
				>
					<div
						data-studio-menu-muted
						className="px-3 py-1.5 text-xs-plus font-medium flex items-center justify-between border-b shrink-0"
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
									data-provider-row={providerId}
									data-highlighted={isHighlighted || undefined}
									onMouseEnter={() => setHighlightedIndex(index)}
									className="group mx-1 rounded-md flex items-center transition-colors"
								>
									<button
										id={`${menuId}-opt-${providerId}`}
										type="button"
										role="menuitemradio"
										aria-checked={isCurrent}
										tabIndex={-1}
										onClick={() => handleSelect(providerId)}
										data-provider-option={providerId}
										className="flex-1 min-w-0 px-2.5 py-1.5 flex items-center gap-2 text-xs text-left cursor-pointer"
										style={{
											color: isCurrent ? theme.colors.accent : theme.colors.textMain,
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
									</button>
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
										className={`mr-1.5 p-1 rounded transition-opacity shrink-0 ${
											isDefault
												? 'opacity-100'
												: 'opacity-0 group-hover:opacity-70 focus-visible:opacity-100 hover:!opacity-100'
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
							{visibleTabCount > 1
								? 'Switches this agent across all tabs; parks outgoing CLI sessions and hands off recent context.'
								: 'Mid-thread switches park this CLI session and hand off recent context.'}
						</div>
					)}
				</ProviderMenuPortal>
			)}
		</div>
	);
});
