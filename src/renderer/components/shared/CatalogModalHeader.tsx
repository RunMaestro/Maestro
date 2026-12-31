import { forwardRef, type ReactNode } from 'react';
import { Github, HelpCircle, RefreshCw, X } from 'lucide-react';
import { formatCacheAge } from '../../../shared/formatters';
import { GhostIconButton } from '../ui/GhostIconButton';
import { Spinner } from '../ui/Spinner';
import type { Theme } from '../../types';
import { elevatedSurfaceStyle } from '../../utils/elevatedSurface';

export interface CatalogModalHeaderProps {
	theme: Theme;
	icon: ReactNode;
	title: string;
	titleId: string;
	/** Help popover trigger tooltip and heading text */
	helpTitle: string;
	helpPopoverId?: string;
	helpPopoverWidthClass?: string;
	showHelp: boolean;
	onToggleHelp: () => void;
	onCloseHelp: () => void;
	helpContent: ReactNode;
	/** External GitHub/docs CTA next to the help button */
	actionLabel: string;
	actionTitle: string;
	onActionClick: () => void;
	/** Cache status indicator (hidden when false) */
	showCacheStatus?: boolean;
	fromCache: boolean;
	cacheAge: number | null;
	isRefreshing: boolean;
	onRefresh: () => void;
	refreshTitle?: string;
	refreshAriaLabel?: string;
	onClose: () => void;
	closeAriaLabel?: string;
	closeIconClassName?: string;
}

/**
 * Shared top header chrome for catalog modals (Symphony, Playbook Exchange):
 * icon + title + help popover + external action link + cache indicator +
 * refresh button + close button.
 *
 * `forwardRef` exposes the help-button DOM node so callers can manage focus
 * when the help popover closes via Escape.
 */
export const CatalogModalHeader = forwardRef<HTMLButtonElement, CatalogModalHeaderProps>(
	function CatalogModalHeader(
		{
			theme,
			icon,
			title,
			titleId,
			helpTitle,
			helpPopoverId,
			helpPopoverWidthClass = 'w-80',
			showHelp,
			onToggleHelp,
			onCloseHelp,
			helpContent,
			actionLabel,
			actionTitle,
			onActionClick,
			showCacheStatus = true,
			fromCache,
			cacheAge,
			isRefreshing,
			onRefresh,
			refreshTitle = 'Refresh',
			refreshAriaLabel,
			onClose,
			closeAriaLabel,
			closeIconClassName = 'w-4 h-4',
		},
		helpButtonRef
	) {
		return (
			<div
				className="relative flex items-center justify-between px-4 py-3 border-b"
				style={{ borderColor: theme.colors.border }}
			>
				<div className="flex items-center gap-2 min-w-0">
					<span className="contents [&>svg]:shrink-0">{icon}</span>
					<h2
						id={titleId}
						className="text-lg font-semibold truncate phone:text-base"
						style={{ color: theme.colors.textMain }}
					>
						{title}
					</h2>
					{/* Phone: anchored to the header row, not the icon, so it cannot hang
					    off the right edge. */}
					<div className="relative phone:static shrink-0">
						<button
							ref={helpButtonRef}
							onClick={onToggleHelp}
							className="p-1 rounded hover:bg-white/10 transition-colors"
							title={helpTitle}
							aria-label="Help"
							aria-expanded={helpPopoverId ? showHelp : undefined}
							aria-controls={helpPopoverId}
						>
							<HelpCircle className="w-4 h-4" style={{ color: theme.colors.textDim }} />
						</button>
						{showHelp && (
							<div
								id={helpPopoverId}
								className={`absolute top-full left-0 mt-2 ${helpPopoverWidthClass} p-4 rounded-lg z-50 phone:left-3 phone:right-3 phone:w-auto`}
								style={{
									...elevatedSurfaceStyle(theme),
								}}
							>
								<h3 className="text-sm font-semibold mb-2" style={{ color: theme.colors.textMain }}>
									{helpTitle}
								</h3>
								{helpContent}
								<div className="mt-3 pt-3 border-t" style={{ borderColor: theme.colors.border }}>
									<button
										onClick={onCloseHelp}
										className="text-xs px-2 py-1 rounded hover:bg-white/10 transition-colors"
										style={{ color: theme.colors.textDim }}
									>
										Close
									</button>
								</div>
							</div>
						)}
					</div>
					<button
						onClick={onActionClick}
						className="px-2 py-1 rounded hover:bg-white/10 transition-colors flex items-center gap-1.5 text-xs whitespace-nowrap shrink-0"
						title={actionTitle}
						style={{ color: theme.colors.textDim }}
					>
						<Github className="w-3.5 h-3.5" />
						<span className="phone:sr-only">{actionLabel}</span>
					</button>
				</div>
				<div className="flex items-center gap-3 shrink-0">
					{showCacheStatus && (
						<span
							className="text-xs whitespace-nowrap phone:hidden"
							style={{ color: theme.colors.textDim }}
						>
							{fromCache ? `Cached ${formatCacheAge(cacheAge)}` : 'Live'}
						</span>
					)}
					<button
						onClick={onRefresh}
						disabled={isRefreshing}
						className="p-1.5 rounded hover:bg-white/10 transition-colors disabled:opacity-50"
						title={refreshTitle}
						aria-label={refreshAriaLabel}
						aria-busy={isRefreshing || undefined}
					>
						{isRefreshing ? (
							<Spinner icon={RefreshCw} size={16} color={theme.colors.textDim} decorative />
						) : (
							<RefreshCw className="w-4 h-4" style={{ color: theme.colors.textDim }} />
						)}
					</button>
					<GhostIconButton
						onClick={onClose}
						padding="p-1.5"
						title="Close (Esc)"
						ariaLabel={closeAriaLabel}
					>
						<X className={closeIconClassName} style={{ color: theme.colors.textDim }} />
					</GhostIconButton>
				</div>
			</div>
		);
	}
);
