/**
 * Shortcuts, Theme, SSH, Environment, Prompts, and About tab searchable-settings entries.
 *
 * Part of the searchableSettings.ts domain-file split, mirroring the
 * settingsStore.ts / settingsMetadata.ts slice decomposition (see
 * settingsAnnotatorSlice.ts for that pattern).
 */

import type { SearchableSetting } from './searchableSettings';

export const SHORTCUTS_SETTINGS: SearchableSetting[] = [
	{
		id: 'shortcuts-tab',
		tab: 'shortcuts',
		tabLabel: 'Shortcuts',
		label: 'Keyboard Shortcuts',
		description: 'Configure keyboard shortcuts for general and AI tab actions',
		keywords: ['keyboard', 'shortcut', 'hotkey', 'keybind', 'binding', 'key'],
	},
];

// ---------------------------------------------------------------------------
// Theme Tab
// ---------------------------------------------------------------------------
export const THEME_SETTINGS: SearchableSetting[] = [
	{
		id: 'theme-surface-gloss',
		tab: 'theme',
		tabLabel: 'Themes',
		label: 'Surface Gloss',
		description:
			'Add a light source to the app chrome so panels read as stacked layers instead of one flat sheet',
		keywords: [
			'gloss',
			'glossy',
			'sheen',
			'shine',
			'intensity',
			'depth',
			'elevation',
			'shadow',
			'highlight',
			'flat',
			'ashy',
			'dull',
			'pop',
			'contrast',
			'chrome',
			'surface',
			'off',
			'strong',
			'max',
		],
	},
	{
		id: 'theme-follow-system',
		tab: 'theme',
		tabLabel: 'Themes',
		label: 'Follow System Appearance',
		description:
			"Match the device's light or dark setting, switching between a chosen light theme and a chosen dark theme",
		keywords: [
			'follow',
			'system',
			'appearance',
			'auto',
			'automatic',
			'light',
			'dark',
			'night',
			'prefers-color-scheme',
			'device',
			'phone',
			'mobile',
			'os',
		],
	},
	{
		id: 'theme-picker',
		tab: 'theme',
		tabLabel: 'Themes',
		label: 'Theme Selection',
		description: 'Choose from dark, light, and vibe themes or create a custom theme',
		keywords: ['theme', 'dark', 'light', 'vibe', 'color', 'appearance', 'mode', 'custom'],
	},
];
export const SSH_SETTINGS: SearchableSetting[] = [
	{
		id: 'ssh-remotes',
		tab: 'ssh',
		tabLabel: 'SSH Hosts',
		label: 'SSH Remote Hosts',
		description:
			'Configure SSH hosts for remote agent execution; test connections before assigning them to agents',
		keywords: [
			'ssh',
			'remote',
			'host',
			'server',
			'connection',
			'agent',
			'execute',
			'test',
			'remote execution',
			'tunnel',
		],
	},
	{
		id: 'ssh-federation-automation',
		tab: 'ssh',
		tabLabel: 'SSH Hosts',
		label: 'Hosted agents',
		description:
			'Run hosted agents on their host and move SSH agents to their host automatically (both off by default), and see what needs you',
		keywords: [
			'federation',
			'run hosted agents on their host',
			'disable hosting',
			'hosting off',
			'federation automation',
			'move ssh agents to their host automatically',
			'move to host',
			'hosted',
			'host',
			'service',
			'systemd',
			'launchd',
			'run now',
			'needs you',
		],
	},
	{
		id: 'ssh-run-on-host',
		tab: 'ssh',
		tabLabel: 'SSH Hosts',
		label: 'Run hosted agents on their host',
		description: 'Connect to each SSH remote to find its Maestro host and run hosted agents there',
		keywords: ['federation', 'hosted agents'],
	},
	{
		id: 'ssh-move-to-host',
		tab: 'ssh',
		tabLabel: 'SSH Hosts',
		label: 'Move SSH agents to their host automatically',
		description:
			'Install, upgrade, and start the Maestro host on a remote, and move SSH agents onto it',
		keywords: ['federation', 'hosted agents', 'migrate'],
	},
	{
		id: 'ssh-ignore-patterns',
		tab: 'ssh',
		tabLabel: 'SSH Hosts',
		label: 'SSH Remote Ignore Patterns',
		description: 'Glob patterns for folders to exclude when indexing remote files',
		keywords: ['ssh', 'ignore', 'patterns', 'remote', 'glob', 'gitignore'],
	},
	{
		id: 'ssh-honor-gitignore',
		tab: 'ssh',
		tabLabel: 'SSH Hosts',
		label: 'Honor .gitignore on SSH remotes',
		description: 'Also leave out what .gitignore files name when indexing remote files',
		keywords: ['file indexing', 'ignore patterns', 'exclude'],
	},
];

// ---------------------------------------------------------------------------
// Environment Tab
// ---------------------------------------------------------------------------
export const ENVIRONMENT_SETTINGS: SearchableSetting[] = [
	{
		id: 'environment-host-media',
		tab: 'environment',
		tabLabel: 'Environment',
		label: 'Host media tools',
		description: 'Configure the local Whisper model directory and check actual host media status',
		keywords: [
			'whisper',
			'model directory',
			'speech recognition',
			'transcription',
			'relay',
			'discord',
			'ffmpeg',
			'ffprobe',
			'whisper-cli',
			'model-directory',
			'MAESTRO_MEDIA_MODEL_DIR',
			'host media tools',
			'available profiles',
			'available models',
			'missing prerequisites',
			'check status',
			'save directory',
			'base',
			'small',
		],
	},
	{
		id: 'environment-global-vars',
		tab: 'environment',
		tabLabel: 'Environment',
		label: 'Global Environment Variables',
		description: 'Variables that apply to all terminal sessions and AI agents',
		keywords: ['env', 'environment', 'variable', 'api key', 'proxy', 'path', 'global'],
	},
];
export const PROMPTS_SETTINGS: SearchableSetting[] = [
	{
		id: 'prompts-editor',
		tab: 'prompts',
		tabLabel: 'Maestro Prompts',
		label: 'Maestro Prompts',
		description:
			'Edit core system prompts by category - Wizard, Inline Wizard, Auto Run, Group Chat, Context, and other Maestro reference includes',
		keywords: [
			'prompt',
			'system prompt',
			'wizard prompt',
			'autorun prompt',
			'auto run prompt',
			'customize',
			'wizard',
			'inline wizard',
			'group chat',
			'context',
			'category',
			'reference',
			'include',
			'maestro prompts',
		],
	},
];

// ---------------------------------------------------------------------------
// About Tab
// ---------------------------------------------------------------------------
export const ABOUT_SETTINGS: SearchableSetting[] = [
	{
		id: 'about-maestro',
		tab: 'about',
		tabLabel: 'About',
		label: 'About Maestro',
		description:
			'Maestro version, tagline, links (website, Discord, docs, privacy), and origin - born on Nov 26, 2025 in Austin, TX',
		keywords: [
			'about',
			'version',
			'maestro',
			'tagline',
			'origin',
			'austin',
			'texas',
			'born',
			'commit',
			'build',
			'website',
			'discord',
			'docs',
			'documentation',
			'privacy',
		],
	},
];
