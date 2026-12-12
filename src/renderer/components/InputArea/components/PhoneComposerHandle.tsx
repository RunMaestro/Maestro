/**
 * PhoneComposerHandle - the grip that folds the composer away on a phone.
 *
 * On a handheld the composer (thinking pill, queue indicator, textarea, toolbar)
 * takes a third of the screen before the keyboard even opens, and most of the
 * time the user is READING, not typing. So on the phone layout the whole
 * composer collapses behind this slim bar; a tap or an upward swipe brings it
 * back, a tap or a downward swipe on the expanded bar folds it again.
 */

import { ChevronDown, ChevronUp, Pencil, SlidersHorizontal } from 'lucide-react';
import type { Theme } from '../../../types';
import { getPermissionModeLabel } from '../../../../shared/agentMetadata';
import { useSwipeGestures } from '../../../hooks/utils/useSwipeGestures';
import { selectStudioEnabled, useSettingsStore } from '../../../stores/settingsStore';
import { selectActiveSession, useSessionStore } from '../../../stores/sessionStore';
import { useGroupChatStore } from '../../../stores/groupChatStore';
import { useComposerInputStore } from '../../../stores/composerInputStore';
import { useOmpWorkbenchStore } from '../../../stores/ompWorkbenchStore';
import { getActiveTab } from '../../../utils/tabHelpers';

export interface PhoneComposerHandleProps {
	theme: Theme;
	/** True when the composer is folded away and this bar is all that shows. */
	collapsed: boolean;
	onToggle: () => void;
	/** The agent or Auto Run is working. */
	busy?: boolean;
	/** Unsent text or staged images are waiting behind the fold. */
	hasDraft?: boolean;
}

export function PhoneComposerHandle({
	theme,
	collapsed,
	onToggle,
	busy = false,
	hasDraft = false,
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
	const draftText = useComposerInputStore((s) =>
		collapsed && hasDraft
			? activeSession?.inputMode === 'terminal'
				? s.terminalValue
				: s.aiValue
			: ''
	);
	const hasAttentionBadge = useOmpWorkbenchStore((s) => {
		if (!studio || !ompWorkbenchEnabled) return false;
		for (const sync of Object.values(s.externalSyncByTab)) {
			if (sync.outOfSync) return true;
		}
		for (const item of Object.values(s.sessions)) {
			if (item.jobs.some((j) => j.status === 'running')) return true;
			if (item.subagents.some((sub) => sub.status === 'running')) return true;
		}
		return false;
	});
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

	if (collapsed && studio && ompWorkbenchEnabled) {
		const isGroupChat = Boolean(activeGroupChatName);
		const subject = activeGroupChatName?.trim() || activeSession?.name?.trim() || 'agent';
		const permMode: 'full' | 'standard' | 'readonly' = activeTab?.readOnlyMode
			? 'readonly'
			: activeTab?.permissionMode === 'standard'
				? 'standard'
				: 'full';
		const permLabel =
			!isGroupChat && activeSession && activeSession.toolType !== 'terminal'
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
					<button
						type="button"
						onClick={() => useOmpWorkbenchStore.getState().setMobileToolsSheetOpen(true)}
						aria-label="Studio tools"
						title="Studio tools"
						data-testid="studio-mobile-tools-trigger"
						className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-xl transition-colors active:bg-[var(--studio-active,var(--bg-hover-wash))] outline-none"
						style={{ color: theme.colors.textDim }}
					>
						<SlidersHorizontal className="w-4 h-4" aria-hidden="true" />
						{hasAttentionBadge && (
							<span
								className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full"
								style={{ backgroundColor: theme.colors.warning }}
							/>
						)}
					</button>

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
						{busy && (
							<span
								className="w-2 h-2 rounded-full animate-pulse shrink-0"
								style={{ backgroundColor: theme.colors.warning }}
								title="Working"
								data-testid="phone-composer-handle-busy"
							/>
						)}
						<span
							className="flex-1 text-base truncate"
							style={{
								color: hasDraft ? theme.colors.textMain : theme.colors.textDim,
								opacity: hasDraft ? 0.92 : 0.8,
							}}
						>
							{hasDraft
								? draftText.trim().replace(/\s+/g, ' ') || 'Continue draft...'
								: isGroupChat
									? `Message ${subject}...`
									: busy
										? `Queue for ${subject}...`
										: `Ask ${subject}...`}
						</span>
						{permLabel && permMode === 'readonly' && (
							<span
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
						{hasDraft && (
							<span
								className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-2xs font-medium shrink-0 border"
								style={{
									backgroundColor: `${theme.colors.warning}1a`,
									borderColor: `${theme.colors.warning}44`,
									color: theme.colors.warning,
								}}
								data-testid="phone-composer-handle-draft"
							>
								<Pencil className="w-3 h-3 shrink-0" aria-hidden="true" />
								<span>Draft</span>
							</span>
						)}
					</button>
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
				{busy && (
					<span
						className="w-2 h-2 rounded-full animate-pulse shrink-0"
						style={{ backgroundColor: theme.colors.warning }}
						title="Working"
						data-testid="phone-composer-handle-busy"
					/>
				)}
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
