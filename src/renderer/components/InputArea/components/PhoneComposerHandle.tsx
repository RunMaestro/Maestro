/**
 * PhoneComposerHandle - the grip that folds the composer away on a phone.
 *
 * On a handheld the composer (thinking pill, queue indicator, textarea, toolbar)
 * takes a third of the screen before the keyboard even opens, and most of the
 * time the user is READING, not typing. So on the phone layout the whole
 * composer collapses behind this slim bar; a tap or an upward swipe brings it
 * back, a tap or a downward swipe on the expanded bar folds it again.
 */

import { ArrowUp, ChevronDown, ChevronUp, Pencil, Plus, SlidersHorizontal } from 'lucide-react';
import type { Theme } from '../../../types';
import { getPermissionModeLabel } from '../../../../shared/agentMetadata';
import { useSwipeGestures } from '../../../hooks/utils/useSwipeGestures';
import { selectStudioEnabled, useSettingsStore } from '../../../stores/settingsStore';
import { selectActiveSession, useSessionStore } from '../../../stores/sessionStore';
import { useGroupChatStore } from '../../../stores/groupChatStore';
import { selectRunningWorkCount, useOmpWorkbenchStore } from '../../../stores/ompWorkbenchStore';
import { getActiveTab } from '../../../utils/tabHelpers';
import { ACCESS_ICONS } from './accessExplanations';

export interface PhoneComposerHandleProps {
	theme: Theme;
	/** True when the composer is folded away and this bar is all that shows. */
	collapsed: boolean;
	onToggle: () => void;
	/** The agent or Auto Run is working. */
	busy?: boolean;
	/** Unsent text or staged images are waiting behind the fold. */
	hasDraft?: boolean;
	draftText?: string;
	/** Studio: the composer's own actions, kept in reach while it is folded. */
	dock?: {
		/** What will run, named the way the open composer names it. */
		model?: string;
		onAttach?: () => void;
		onSend: () => void;
	};
}

export function PhoneComposerHandle({
	theme,
	collapsed,
	onToggle,
	busy = false,
	hasDraft = false,
	draftText = '',
	dock,
}: PhoneComposerHandleProps) {
	// Swipe in the direction the composer would move: up to reveal, down to fold.
	const swipe = useSwipeGestures({
		onSwipeUp: collapsed ? onToggle : undefined,
		onSwipeDown: collapsed ? undefined : onToggle,
	});
	const studio = useSettingsStore(selectStudioEnabled);
	const ompWorkbenchEnabled = useSettingsStore((s) => Boolean(s.encoreFeatures.ompWorkbench));
	const activeSession = useSessionStore(selectActiveSession);
	const activeGroupChatName = useGroupChatStore((s) =>
		s.activeGroupChatId
			? (s.groupChats.find((gc) => gc.id === s.activeGroupChatId)?.name ?? null)
			: null
	);
	const activeTab = activeSession ? getActiveTab(activeSession) : null;
	const runningCount = useOmpWorkbenchStore((s) =>
		collapsed && studio && ompWorkbenchEnabled ? selectRunningWorkCount(s) : 0
	);
	const outOfSync = useOmpWorkbenchStore(
		(s) =>
			collapsed &&
			studio &&
			ompWorkbenchEnabled &&
			Object.values(s.externalSyncByTab).some((sync) => sync.outOfSync)
	);
	const Chevron = collapsed ? ChevronUp : ChevronDown;

	const handleExpandAndFocus = () => {
		onToggle();
		requestAnimationFrame(() => {
			requestAnimationFrame(() => {
				const textarea = document.querySelector<HTMLTextAreaElement>(
					'[data-tour="input-area"] textarea, textarea[data-testid="chat-composer-textarea"]'
				);
				textarea?.focus();
			});
		});
	};

	const handleExpandToSettings = () => {
		onToggle();
		requestAnimationFrame(() => {
			requestAnimationFrame(() => {
				document
					.querySelector<HTMLButtonElement>('[data-testid="composer-options-button"]')
					?.click();
			});
		});
	};

	if (collapsed && studio) {
		const isGroupChat = Boolean(activeGroupChatName);
		const isTerminal = !isGroupChat && activeSession?.inputMode === 'terminal';
		const permMode: 'full' | 'standard' | 'readonly' = activeTab?.readOnlyMode
			? 'readonly'
			: activeTab?.permissionMode === 'standard'
				? 'standard'
				: 'full';
		const AccessIcon = ACCESS_ICONS[permMode];
		const permLabel =
			!isGroupChat && !isTerminal && activeSession && activeSession.toolType !== 'terminal'
				? getPermissionModeLabel(permMode, activeSession.toolType)
				: null;

		return (
			<div
				data-studio-mobile-composer-dock
				className="w-full px-3 pt-1.5 shrink-0 select-none"
				style={{
					backgroundColor: theme.colors.bgMain,
					paddingBottom: '0.625rem',
				}}
			>
				<div
					data-studio-mobile-composer-pill
					className="w-full min-h-[48px] pl-1.5 pr-2 py-1.5 rounded-2xl border flex items-center gap-1.5 transition-colors"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
					}}
				>
					{ompWorkbenchEnabled && (
						<button
							type="button"
							onClick={() => useOmpWorkbenchStore.getState().setMobileToolsSheetOpen(true)}
							aria-label="Studio tools"
							title="Studio tools"
							data-testid="studio-mobile-tools-trigger"
							className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-xl transition-colors active:bg-[var(--studio-active,var(--bg-hover-wash))] outline-none"
							style={{ color: theme.colors.textDim }}
						>
							<SlidersHorizontal size={19} aria-hidden="true" />
							{runningCount > 0 ? (
								<span data-studio-work-count={runningCount}>{runningCount}</span>
							) : (
								outOfSync && (
									<span
										className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full"
										style={{ backgroundColor: theme.colors.warning }}
									/>
								)
							)}
						</button>
					)}

					{dock?.onAttach && (
						<button
							type="button"
							onClick={dock.onAttach}
							data-studio-dock-attach
							aria-label="Attach image"
							className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full outline-none"
							style={{ color: theme.colors.textDim }}
						>
							<Plus className="w-5 h-5" aria-hidden="true" />
						</button>
					)}

					<button
						type="button"
						onClick={handleExpandAndFocus}
						{...swipe.handlers}
						aria-expanded={false}
						aria-label="Show composer"
						data-testid="phone-composer-handle"
						className="flex-1 min-h-[36px] min-w-0 px-1.5 flex items-center gap-2 text-left outline-none active:opacity-80"
						style={{ color: theme.colors.textDim }}
					>
						<span
							data-studio-draft-preview={hasDraft ? 'draft' : 'empty'}
							className="flex-1 text-base truncate"
							style={{
								color: hasDraft ? theme.colors.textMain : theme.colors.textDim,
								opacity: 1,
							}}
						>
							{hasDraft
								? draftText.trim().replace(/\s+/g, ' ') || 'Continue draft'
								: isTerminal
									? 'Enter a command'
									: busy
										? 'Queue a message'
										: 'Write a message'}
						</span>
						{permLabel && permMode === 'readonly' && !dock?.model && (
							<span
								data-studio-readonly
								className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-2xs font-medium shrink-0 border"
								style={{
									backgroundColor: 'transparent',
									borderColor: `${theme.colors.accent}44`,
									color: theme.colors.accent,
								}}
								title={`Permission mode: ${permLabel}`}
							>
								<span>{permLabel}</span>
							</span>
						)}
						{hasDraft && !dock && (
							<span
								className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-2xs font-medium shrink-0 border"
								style={{
									backgroundColor: 'var(--studio-active)',
									borderColor: 'var(--studio-line)',
									color: theme.colors.textMain,
								}}
								data-testid="phone-composer-handle-draft"
							>
								<Pencil className="w-3 h-3 shrink-0" aria-hidden="true" />
								<span>Draft</span>
							</span>
						)}
					</button>
					{dock?.model && !hasDraft && !isTerminal && !isGroupChat && (
						<button
							type="button"
							onClick={handleExpandToSettings}
							data-studio-dock-model
							className="inline-flex items-center gap-1.5 shrink-0 min-w-0 outline-none"
							style={{ color: theme.colors.textDim }}
							aria-label={`${permLabel ? `${permLabel}, ` : ''}${dock.model}. Change`}
						>
							{permLabel && (
								<AccessIcon
									className="w-4 h-4 shrink-0"
									style={{ color: permMode === 'full' ? theme.colors.warning : undefined }}
									aria-hidden="true"
								/>
							)}
							<span className="truncate">{dock.model}</span>
						</button>
					)}
					{dock && (
						<button
							type="button"
							onClick={() => (hasDraft ? dock.onSend() : handleExpandAndFocus())}
							data-studio-dock-send
							aria-label={hasDraft ? 'Send message' : 'Write a message to send'}
							className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full outline-none"
							style={{
								backgroundColor: hasDraft ? theme.colors.accent : `${theme.colors.textMain}14`,
								color: hasDraft ? theme.colors.accentForeground : theme.colors.textDim,
							}}
						>
							<ArrowUp className="w-4 h-4" aria-hidden="true" />
						</button>
					)}
				</div>
			</div>
		);
	}

	if (!collapsed && studio) {
		return (
			<button
				type="button"
				onClick={onToggle}
				{...swipe.handlers}
				aria-expanded={true}
				aria-label="Hide composer"
				data-testid="phone-composer-handle"
				data-studio-composer-collapse-handle
				className="w-full min-h-[20px] flex items-center justify-center gap-2 py-1.5 select-none outline-none"
				style={{
					backgroundColor: 'transparent',
					color: theme.colors.textDim,
				}}
			>
				<span
					className="h-1 w-9 rounded-full shrink-0 opacity-60"
					style={{ backgroundColor: theme.colors.border }}
					aria-hidden="true"
				/>
			</button>
		);
	}

	return (
		<button
			type="button"
			onClick={onToggle}
			{...swipe.handlers}
			aria-expanded={!collapsed}
			aria-label={collapsed ? 'Show composer' : 'Hide composer'}
			data-testid="phone-composer-handle"
			className="w-full flex items-center justify-center gap-2 py-2 select-none outline-none"
			style={{
				backgroundColor: theme.colors.bgSidebar,
				color: theme.colors.textDim,
				borderTop: collapsed ? `1px solid ${theme.colors.border}` : undefined,
			}}
		>
			{busy && (
				<span
					className="w-2 h-2 rounded-full animate-pulse shrink-0"
					style={{ backgroundColor: theme.colors.warning }}
					title="Working"
					data-testid="phone-composer-handle-busy"
				/>
			)}
			<span
				className="h-1 w-10 rounded-full shrink-0"
				style={{ backgroundColor: theme.colors.border }}
				aria-hidden="true"
			/>
			{hasDraft && collapsed && (
				<Pencil
					className="w-3 h-3 shrink-0"
					style={{ color: theme.colors.warning }}
					aria-hidden="true"
					data-testid="phone-composer-handle-draft"
				/>
			)}
			<Chevron className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
		</button>
	);
}
