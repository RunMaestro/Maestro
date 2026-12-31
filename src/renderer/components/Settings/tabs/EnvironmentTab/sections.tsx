/**
 * Environment tab sections, in display order: the variables, shell, and outside
 * programs Maestro works with. Each one reads its own settings so the tab and
 * the Settings search can mount it independently (see settingsSections.ts).
 */

import type { SettingsSectionDef } from '../../settingsSections';
import {
	BrowserSection,
	GitHubCliSection,
	GlobalEnvVarsSection,
	ShellSettingsSection,
} from './components';

export const ENVIRONMENT_SECTIONS: readonly SettingsSectionDef[] = [
	{
		key: 'globalEnvVars',
		settingIds: ['environment-global-vars'],
		Component: GlobalEnvVarsSection,
	},
	{ key: 'shell', settingIds: ['general-default-shell'], Component: ShellSettingsSection },
	{ key: 'githubCli', settingIds: ['general-gh-path'], Component: GitHubCliSection },
	{
		key: 'browser',
		settingIds: [
			'general-browser',
			'general-share-browser-session',
			'general-html-double-click',
			'general-browser-keepalive',
			'general-design-mode-collapse-panels',
		],
		Component: BrowserSection,
	},
];
