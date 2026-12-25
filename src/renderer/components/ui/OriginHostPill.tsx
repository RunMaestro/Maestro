/**
 * OriginHostPill - the one-line pill that names the computer a message or a History entry came
 * from. The name truncates when the row is tight; the title always holds the whole of it.
 */

import { Server } from 'lucide-react';
import { displayHostName } from '../../../shared/hostName';
import type { Theme } from '../../types';

export interface OriginHostPillProps {
	hostname: string;
	theme: Theme;
	/** The words ahead of the name in the tooltip. */
	titlePrefix?: string;
	className?: string;
}

export function OriginHostPill({
	hostname,
	theme,
	titlePrefix = 'Origin:',
	className = 'min-w-0 max-w-full',
}: OriginHostPillProps) {
	return (
		<span
			className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-2xs font-mono font-bold whitespace-nowrap ${className}`}
			style={{
				backgroundColor: theme.colors.bgActivity,
				color: theme.colors.textDim,
				border: `1px solid ${theme.colors.border}`,
			}}
			title={`${titlePrefix} ${hostname}`}
			data-testid="origin-host-pill"
		>
			<Server className="w-2.5 h-2.5 shrink-0" />
			<span className="truncate">{displayHostName(hostname)}</span>
		</span>
	);
}
