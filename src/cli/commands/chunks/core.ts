// Fast everyday CLI commands chunk (`dist/cli/maestro-cli-core.cjs`).
// Kept free of heavy optional domains (agent SDKs, Cue, Host, Dataview,
// Pianola, and Federation peer-resolver) for sub-150ms everyday commands.

import type { Command } from 'commander';
import type { LiteControlAction } from '../../../shared/lite-control';
import { sendLiteCommand } from '../../services/lite-client';

export { status } from '../status';
export { version } from '../version';
export { completions } from '../completions';
export { listGroups } from '../list-groups';
export { listAgents } from '../list-agents';
export { listPlaybooks } from '../list-playbooks';
export { listSessions } from '../list-sessions';
export { listSshRemotes } from '../list-ssh-remotes';
export { listModels } from '../list-models';
export { listProviders } from '../list-providers';
export { listTerminals } from '../list-terminals';
export { openFile } from '../open-file';
export { openVisualization } from '../open-visualization';
export { imageList, imageSave } from '../image';
export { openGraph } from '../open-graph';
export * as browserCmd from '../open-browser';
export { openModal } from '../open-modal';
export { openTerminal } from '../open-terminal';
export { refreshFiles } from '../refresh-files';
export { filesRoot } from '../files-root';
export { refreshAutoRun } from '../refresh-auto-run';
export { settingsList } from '../settings-list';
export { settingsGet, settingsMediaStatus } from '../settings-get';
export { settingsSet } from '../settings-set';
export { settingsReset } from '../settings-reset';
export * as settingsAgentCmd from '../settings-agent';
export * as displayCmd from '../display-font';
export { displayHeading } from '../display-heading';
export { promptsGet, promptsList } from '../prompts-get';
export * as windowCmd from '../window';
export * as curtainsCmd from '../curtains';
export * as navCmd from '../nav';
export * as modalCmd from '../modal';
export * as snoozeCmd from '../snooze';
export { focusAgent, switchMode } from '../agent-control';
export { doctor } from '../doctor';
export { gitCommand } from '../git';
export { notifyToast } from '../notify-toast';
export { notifyFlash } from '../notify-flash';
export { notificationInbox } from '../notification-inbox';

/** Execute a Maestro Lite control action (mirrors `src/cli/commands/lite.ts`). */
export async function runLiteCommand(
	action: LiteControlAction,
	command: Command,
	payload?: () => unknown | Promise<unknown>
): Promise<void> {
	const options = command.optsWithGlobals();
	try {
		if ((action === 'remove' || action === 'trust' || action === 'close') && options.yes !== true) {
			throw new Error('This destructive Lite action requires --yes.');
		}
		const result = await sendLiteCommand(action, await payload?.(), {
			userData: typeof options.userData === 'string' ? options.userData : undefined,
			confirmed: options.yes === true,
		});
		console.log(JSON.stringify(result, null, 2));
		if (!result.success) process.exitCode = 1;
	} catch (error) {
		console.log(
			JSON.stringify(
				{ success: false, error: error instanceof Error ? error.message : String(error) },
				null,
				2
			)
		);
		process.exitCode = 1;
	}
}
