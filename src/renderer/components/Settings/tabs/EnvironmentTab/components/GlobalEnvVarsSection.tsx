/**
 * Global environment variables that cascade to all agents and terminal sessions. Per-agent env vars
 * (configured in agent settings) override these globals.
 */

import { Globe } from 'lucide-react';
import { useSettings } from '../../../../../hooks/settings/useSettings';
import { useKnownAuthDirs } from '../../../../../hooks/agent/useKnownAuthDirs';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import type { SettingsSectionProps } from '../../../settingsSections';
import { EnvVarsEditor } from '../../../EnvVarsEditor';
import { useKnownEnvVarKeys } from '../../../../../hooks/agent/useKnownEnvVarKeys';

export function GlobalEnvVarsSection({ theme }: SettingsSectionProps) {
	const { shellEnvVars, setShellEnvVars, shellEnvVarsDisabled, setShellEnvVarsDisabled } =
		useSettings();
	const knownAuthDirs = useKnownAuthDirs();
	const knownEnvVarKeys = useKnownEnvVarKeys();

	return (
		<div data-setting-id="environment-global-vars">
			<SettingsSectionHeading
				icon={Globe}
				description="Variables set here apply to all terminal sessions and AI agents. Per-agent environment variables (configured in each agent's settings) take precedence when both define the same key. Common use cases: API keys, proxy settings, custom tool paths. Use the eye button to switch a variable off: it stays in this list with its value intact, but is no longer passed to anything Maestro runs."
			>
				Global Environment Variables
			</SettingsSectionHeading>
			<EnvVarsEditor
				envVars={shellEnvVars}
				setEnvVars={setShellEnvVars}
				disabledEnvVars={shellEnvVarsDisabled}
				setDisabledEnvVars={setShellEnvVarsDisabled}
				knownEnvVarKeys={knownEnvVarKeys}
				theme={theme}
				label={null}
				description={null}
				knownAuthDirs={knownAuthDirs}
			/>
		</div>
	);
}
