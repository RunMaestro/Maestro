import { forwardRef } from 'react';
import { Music } from 'lucide-react';
import { CatalogModalHeader } from '../../shared/CatalogModalHeader';
import type { Theme } from '../../../types';
import { buildMaestroUrl } from '../../../utils/buildMaestroUrl';
import { openUrl } from '../../../utils/openUrl';

export interface SymphonyHeaderProps {
	theme: Theme;
	/** Show the "Cached / Live" indicator. Hidden on tabs other than Projects. */
	showCacheStatus: boolean;
	fromCache: boolean;
	cacheAge: number | null;
	isRefreshing: boolean;
	onRefresh: () => void;
	onClose: () => void;
	/** Sets the shared `showHelp` flag in the shell. The header owns the popover UI. */
	showHelp: boolean;
	onToggleHelp: () => void;
	onCloseHelp: () => void;
}

/**
 * Top header of the SymphonyModal - title, help popover, register-link,
 * refresh button, close button.
 *
 * `forwardRef` exposes the help-button DOM node so the shell can manage focus
 * when the help popover is opened by the layer-stack Esc handler.
 */
export const SymphonyHeader = forwardRef<HTMLButtonElement, SymphonyHeaderProps>(
	function SymphonyHeader(
		{
			theme,
			showCacheStatus,
			fromCache,
			cacheAge,
			isRefreshing,
			onRefresh,
			onClose,
			showHelp,
			onToggleHelp,
			onCloseHelp,
		},
		helpButtonRef
	) {
		return (
			<CatalogModalHeader
				ref={helpButtonRef}
				theme={theme}
				icon={<Music className="w-5 h-5" style={{ color: theme.colors.accent }} />}
				title="Maestro Symphony"
				titleId="symphony-modal-title"
				helpTitle="About Maestro Symphony"
				helpPopoverId="symphony-help-popover"
				helpPopoverWidthClass="w-80"
				showHelp={showHelp}
				onToggleHelp={onToggleHelp}
				onCloseHelp={onCloseHelp}
				helpContent={
					<>
						<p className="text-xs mb-3" style={{ color: theme.colors.textDim }}>
							Symphony connects Maestro users with open source projects seeking AI-assisted
							contributions. Browse projects, find issues labeled with{' '}
							<code
								className="px-1 py-0.5 rounded text-xs"
								style={{ backgroundColor: theme.colors.bgActivity }}
							>
								runmaestro.ai
							</code>
							, and contribute by running Auto Run documents that maintainers have prepared.
						</p>
						<h4 className="text-xs font-semibold mb-1" style={{ color: theme.colors.textMain }}>
							Register Your Project
						</h4>
						<p className="text-xs mb-2" style={{ color: theme.colors.textDim }}>
							Want to receive Symphony contributions for your open source project? Add your
							repository to the registry:
						</p>
						<button
							onClick={() => {
								openUrl(buildMaestroUrl('https://docs.runmaestro.ai/symphony'));
								onCloseHelp();
							}}
							className="text-xs hover:opacity-80 transition-colors"
							style={{ color: theme.colors.accent }}
						>
							docs.runmaestro.ai/symphony
						</button>
					</>
				}
				actionLabel="Register Your Project"
				actionTitle="Register your project for Symphony contributions"
				onActionClick={() => {
					openUrl(buildMaestroUrl('https://docs.runmaestro.ai/symphony'));
				}}
				showCacheStatus={showCacheStatus}
				fromCache={fromCache}
				cacheAge={cacheAge}
				isRefreshing={isRefreshing}
				onRefresh={onRefresh}
				refreshTitle="Refresh"
				onClose={onClose}
			/>
		);
	}
);
