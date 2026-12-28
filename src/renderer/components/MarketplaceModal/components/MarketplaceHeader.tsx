import { forwardRef } from 'react';
import { Github, HelpCircle, LayoutGrid, RefreshCw, X } from 'lucide-react';
import { formatCacheAge } from '../../../../shared/formatters';
import { GhostIconButton } from '../../ui/GhostIconButton';
import { buildMaestroUrl } from '../../../utils/buildMaestroUrl';
import { openUrl } from '../../../utils/openUrl';
import type { MarketplaceHeaderProps } from '../types';
import { elevatedSurfaceStyle } from '../../../utils/elevatedSurface';

export const MarketplaceHeader = forwardRef<HTMLButtonElement, MarketplaceHeaderProps>(
	function MarketplaceHeader(
		{
			theme,
			fromCache,
			cacheAge,
			isRefreshing,
			showHelp,
			onToggleHelp,
			onCloseHelp,
			onRefresh,
			onClose,
		},
		helpButtonRef
	) {
		return (
			<div
				className="relative flex items-center justify-between px-4 py-3 border-b"
				style={{ borderColor: theme.colors.border }}
			>
				<div className="flex items-center gap-2 min-w-0">
					<LayoutGrid className="w-5 h-5 shrink-0" style={{ color: theme.colors.accent }} />
					<h2
						id="marketplace-title"
						className="text-lg font-semibold truncate phone:text-base"
						style={{ color: theme.colors.textMain }}
					>
						Playbook Exchange
					</h2>
					{/* Phone: anchored to the header row, not the icon, so it cannot hang
					    off the right edge. */}
					<div className="relative phone:static shrink-0">
						<button
							ref={helpButtonRef}
							onClick={onToggleHelp}
							className="p-1 rounded hover:bg-white/10 transition-colors"
							title="About the Playbook Exchange"
							aria-label="Help"
						>
							<HelpCircle className="w-4 h-4" style={{ color: theme.colors.textDim }} />
						</button>
						{showHelp && (
							<div
								className="absolute top-full left-0 mt-2 w-96 p-4 rounded-lg z-50 phone:left-3 phone:right-3 phone:w-auto"
								style={{
									...elevatedSurfaceStyle(theme),
								}}
							>
								<h3 className="text-sm font-semibold mb-2" style={{ color: theme.colors.textMain }}>
									About the Playbook Exchange
								</h3>
								<p className="text-xs mb-3" style={{ color: theme.colors.textDim }}>
									The Playbook Exchange is a curated collection of Auto Run playbooks for common
									workflows. Browse, preview, and import playbooks directly into your Auto Run
									folder.
								</p>
								<h4 className="text-xs font-semibold mb-1" style={{ color: theme.colors.textMain }}>
									Use One as Reference
								</h4>
								<p className="text-xs mb-3" style={{ color: theme.colors.textDim }}>
									A playbook does not have to be run as-is. Import one to pull it down locally, then
									talk to your agent about what you want and point it at the imported file as
									reference material. Customize it to your desire.
								</p>
								<h4 className="text-xs font-semibold mb-1" style={{ color: theme.colors.textMain }}>
									Submit Your Playbook
								</h4>
								<p className="text-xs mb-2" style={{ color: theme.colors.textDim }}>
									Want to share your playbook with the community? Submit a pull request to the
									Maestro-Playbooks repository:
								</p>
								<button
									onClick={() => {
										openUrl('https://github.com/RunMaestro/Maestro-Playbooks');
										onCloseHelp();
									}}
									className="text-xs hover:opacity-80 transition-colors"
									style={{ color: theme.colors.accent }}
								>
									github.com/RunMaestro/Maestro-Playbooks
								</button>
								<button
									onClick={() => {
										openUrl(buildMaestroUrl('https://docs.runmaestro.ai/playbook-exchange'));
										onCloseHelp();
									}}
									className="text-xs hover:opacity-80 transition-colors mt-2 block"
									style={{ color: theme.colors.accent }}
								>
									Read more at docs.runmaestro.ai/playbook-exchange
								</button>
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
						onClick={() => {
							openUrl('https://github.com/RunMaestro/Maestro-Playbooks');
						}}
						className="px-2 py-1 rounded hover:bg-white/10 transition-colors flex items-center gap-1.5 text-xs whitespace-nowrap shrink-0"
						title="Submit your playbook to the community"
						style={{ color: theme.colors.textDim }}
					>
						<Github className="w-3.5 h-3.5" />
						<span className="phone:sr-only">Submit Playbook via GitHub</span>
					</button>
				</div>
				<div className="flex items-center gap-3 shrink-0">
					<span
						className="text-xs whitespace-nowrap phone:hidden"
						style={{ color: theme.colors.textDim }}
					>
						{fromCache ? `Cached ${formatCacheAge(cacheAge)}` : 'Live'}
					</span>
					<button
						onClick={onRefresh}
						disabled={isRefreshing}
						className="p-1.5 rounded hover:bg-white/10 transition-colors disabled:opacity-50"
						title="Refresh marketplace data"
						aria-label="Refresh marketplace"
						aria-busy={isRefreshing}
					>
						<RefreshCw
							className={`w-4 h-4 ${isRefreshing ? 'animate-spin' : ''}`}
							style={{ color: theme.colors.textDim }}
						/>
					</button>
					<GhostIconButton
						onClick={onClose}
						padding="p-1.5"
						title="Close (Esc)"
						ariaLabel="Close marketplace"
					>
						<X className="w-5 h-5" style={{ color: theme.colors.textDim }} />
					</GhostIconButton>
				</div>
			</div>
		);
	}
);
