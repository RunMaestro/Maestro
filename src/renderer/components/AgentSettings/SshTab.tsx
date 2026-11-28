/**
 * SshTab - where the agent's process runs: the SSH remote selector with its
 * remote working directory override and history sync toggles. `children` render
 * under the selector (Edit Agent puts the Hosted agent switch there).
 */

import type { ReactNode } from 'react';
import { SshRemoteSelector, type SshRemoteSelectorProps } from '../shared/SshRemoteSelector';
import { AgentSettingsPanel, type AgentSettingsPanelBaseProps } from './AgentSettingsPanel';

export interface SshTabProps
	extends AgentSettingsPanelBaseProps, Omit<SshRemoteSelectorProps, 'theme' | 'compact'> {
	children?: ReactNode;
}

export function SshTab({ theme, idPrefix, children, ...selector }: SshTabProps) {
	return (
		<AgentSettingsPanel theme={theme} idPrefix={idPrefix} tab="ssh">
			<SshRemoteSelector theme={theme} {...selector} />
			{children}
		</AgentSettingsPanel>
	);
}
