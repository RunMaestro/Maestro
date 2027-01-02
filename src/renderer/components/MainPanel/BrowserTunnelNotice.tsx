/**
 * What a browser tab says about the machine it loads through: the pill in its toolbar, and the
 * notice in place of the page when that machine cannot be reached or did not open the address.
 */

import { Unplug } from 'lucide-react';
import type { ReactNode } from 'react';
import type { Theme } from '../../types';
import type { RemoteBrowserTunnelStatus } from '../../hooks/browser/useBrowserTunnel';
import { EmptyStatePlaceholder } from '../ui/EmptyStatePlaceholder';
import { MiniBadge } from '../ui/MiniBadge';
import { Spinner } from '../ui/Spinner';

export function BrowserTunnelPill({
	theme,
	tunnel,
}: {
	theme: Theme;
	tunnel: RemoteBrowserTunnelStatus;
}) {
	return (
		<MiniBadge
			label={tunnel.machine}
			theme={theme}
			color={tunnel.state === 'up' ? theme.colors.accent : theme.colors.error}
			title={
				tunnel.state === 'up'
					? `This tab loads through ${tunnel.machine}. localhost is ${tunnel.machine}.`
					: `This tab loads through ${tunnel.machine}, which is not reachable now.`
			}
			className="truncate max-w-[min(12rem,25%)] normal-case"
			testId="browser-tab-machine"
		/>
	);
}

interface NoticeProps {
	theme: Theme;
	icon?: ReactNode;
	title: string;
	description?: ReactNode;
	onRetry?: () => void;
}

function Notice({ theme, icon, title, description, onRetry }: NoticeProps) {
	return (
		<div
			role="alert"
			className="absolute inset-0 z-20 flex items-center justify-center overflow-auto select-text"
			style={{ backgroundColor: theme.colors.bgMain }}
			data-testid="browser-tunnel-notice"
		>
			<EmptyStatePlaceholder
				theme={theme}
				icon={icon}
				title={title}
				titleTone="heading"
				description={description}
				action={
					onRetry && (
						<button
							type="button"
							onClick={onRetry}
							className="px-3 py-1.5 rounded text-sm font-medium whitespace-nowrap"
							style={{ backgroundColor: theme.colors.accent, color: theme.colors.accentForeground }}
						>
							Retry
						</button>
					)
				}
			/>
		</div>
	);
}

/** The tunnel is not up: connecting for the first time, or down with the reason. */
export function BrowserTunnelNotice({
	theme,
	tunnel,
	onRetry,
}: {
	theme: Theme;
	tunnel: RemoteBrowserTunnelStatus;
	onRetry: () => void;
}) {
	if (tunnel.state === 'connecting' && !tunnel.error) {
		return (
			<Notice
				theme={theme}
				icon={<Spinner size={28} />}
				title={`Connecting to ${tunnel.machine}`}
			/>
		);
	}
	return (
		<Notice
			theme={theme}
			icon={<Unplug className="w-7 h-7" />}
			title={
				tunnel.refused ? `${tunnel.machine} does not allow this` : `Cannot reach ${tunnel.machine}`
			}
			description={
				<>
					<p>{tunnel.error}</p>
					<p className="mt-2">
						This agent&apos;s browser tabs load through {tunnel.machine}, so nothing was loaded from
						this computer. To change that, turn off &quot;Load browser tabs through the remote
						machine&quot; in Edit Agent.
					</p>
				</>
			}
			onRetry={onRetry}
		/>
	);
}

/** The tunnel is up, and the machine did not open the page. */
export function BrowserTunnelLoadError({
	theme,
	machine,
	url,
	reason,
	onRetry,
}: {
	theme: Theme;
	machine: string;
	url: string;
	reason: string;
	onRetry: () => void;
}) {
	return (
		<Notice
			theme={theme}
			icon={<Unplug className="w-7 h-7" />}
			title={`${machine} could not open this page`}
			description={
				<>
					<p className="break-all">{url}</p>
					<p className="mt-2">{reason}</p>
				</>
			}
			onRetry={onRetry}
		/>
	);
}
