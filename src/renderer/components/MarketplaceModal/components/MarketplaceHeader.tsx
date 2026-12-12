import { forwardRef } from 'react';
import { LayoutGrid } from 'lucide-react';
import { CatalogModalHeader } from '../../shared/CatalogModalHeader';
import { buildMaestroUrl } from '../../../utils/buildMaestroUrl';
import { openUrl } from '../../../utils/openUrl';
import type { MarketplaceHeaderProps } from '../types';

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
			<CatalogModalHeader
				ref={helpButtonRef}
				theme={theme}
				icon={<LayoutGrid className="w-5 h-5" style={{ color: theme.colors.accent }} />}
				title="Playbook Exchange"
				titleId="marketplace-title"
				helpTitle="About the Playbook Exchange"
				helpPopoverWidthClass="w-96"
				showHelp={showHelp}
				onToggleHelp={onToggleHelp}
				onCloseHelp={onCloseHelp}
				helpContent={
					<>
						<p className="text-xs mb-3" style={{ color: theme.colors.textDim }}>
							The Playbook Exchange is a curated collection of Auto Run playbooks for common
							workflows. Browse, preview, and import playbooks directly into your Auto Run folder.
						</p>
						<h4 className="text-xs font-semibold mb-1" style={{ color: theme.colors.textMain }}>
							Use One as Reference
						</h4>
						<p className="text-xs mb-3" style={{ color: theme.colors.textDim }}>
							A playbook does not have to be run as-is. Import one to pull it down locally, then
							talk to your agent about what you want and point it at the imported file as reference
							material. Customize it to your desire.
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
					</>
				}
				actionLabel="Submit Playbook via GitHub"
				actionTitle="Submit your playbook to the community"
				onActionClick={() => {
					openUrl('https://github.com/RunMaestro/Maestro-Playbooks');
				}}
				fromCache={fromCache}
				cacheAge={cacheAge}
				isRefreshing={isRefreshing}
				onRefresh={onRefresh}
				refreshTitle="Refresh marketplace data"
				refreshAriaLabel="Refresh marketplace"
				onClose={onClose}
				closeAriaLabel="Close marketplace"
				closeIconClassName="w-5 h-5"
			/>
		);
	}
);
