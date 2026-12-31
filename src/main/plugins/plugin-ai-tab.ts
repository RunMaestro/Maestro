import { resolveNewTabDefaults, type NewTabDefaultSettings } from '../../shared/newTabDefaults';

export interface PluginAiTabOptions {
	id: string;
	createdAt: number;
	name?: string | null;
	/** The user's stored settings; the tab starts with their new-tab defaults. */
	settings: NewTabDefaultSettings;
}

/**
 * The empty AI tab behind the plugin `tabs.create` and `sessions.create` verbs.
 * Main-side counterpart of the renderer's `createBlankAiTab()`, for the plugin
 * verbs that write the sessions store directly.
 */
export function createPluginAiTab({ id, createdAt, name = null, settings }: PluginAiTabOptions) {
	return {
		id,
		agentSessionId: null,
		name,
		starred: false,
		logs: [],
		inputValue: '',
		stagedImages: [],
		createdAt,
		state: 'idle',
		...resolveNewTabDefaults(settings),
	};
}
