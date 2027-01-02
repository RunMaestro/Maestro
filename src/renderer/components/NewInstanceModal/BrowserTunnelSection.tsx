/**
 * BrowserTunnelSection - the Edit Agent switch for loading an agent's browser tabs through the
 * machine it runs on. Shown only for an agent that runs on another machine. On by default.
 */

import React from 'react';

import type { Theme } from '../../types';
import { Checkbox } from '../ui/Checkbox';

interface BrowserTunnelSectionProps {
	theme: Theme;
	enabled: boolean;
	onChange: (enabled: boolean) => void;
}

export function BrowserTunnelSection({
	theme,
	enabled,
	onChange,
}: BrowserTunnelSectionProps): React.ReactElement {
	return (
		<div>
			<div
				className="block text-xs font-bold opacity-70 uppercase mb-2"
				style={{ color: theme.colors.textMain }}
			>
				Browser Tabs
			</div>
			<label
				className="flex items-start gap-2 px-2 py-1.5 rounded cursor-pointer transition-colors hover:bg-white/5"
				style={{ backgroundColor: theme.colors.bgActivity }}
			>
				<Checkbox
					theme={theme}
					checked={enabled}
					onChange={onChange}
					className="mt-0.5"
					aria-label="Load browser tabs through the remote machine"
				/>
				<div className="flex flex-col min-w-0">
					<span className="text-xs font-medium" style={{ color: theme.colors.textMain }}>
						Load browser tabs through the remote machine
					</span>
					<span className="text-2xs" style={{ color: theme.colors.textDim }}>
						localhost in a browser tab is the machine this agent runs on, so its dev servers open.
						All of the agent's browser traffic goes that way. Off: tabs load from this computer.
					</span>
				</div>
			</label>
		</div>
	);
}
