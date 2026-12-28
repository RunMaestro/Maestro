// Open terminal command - open a new terminal tab in the Maestro desktop app.
//
// Switches to the new tab, as it always has. Pass --background to create it
// without moving the view - the tab still appears in the agent's tab bar.

import { resolveTargetSessionId } from '../services/maestro-client';
import { resolveBackgroundFlag } from '../../shared/focusPlacement';
import { runDesktopCommand } from '../services/session-command';

interface OpenTerminalOptions {
	agent?: string;
	cwd?: string;
	shell?: string;
	name?: string;
	command?: string;
	background?: boolean;
	inputRequired?: boolean;
	focus?: boolean;
	json?: boolean;
}

export async function openTerminal(options: OpenTerminalOptions): Promise<void> {
	const sessionId = resolveTargetSessionId(options.agent);
	const background = resolveBackgroundFlag(options, 'open-terminal');

	await runDesktopCommand<{
		type: string;
		success: boolean;
		error?: string;
		tabId?: string;
	}>({
		payload: {
			type: 'open_terminal_tab',
			sessionId,
			cwd: options.cwd,
			shell: options.shell,
			name: options.name,
			command: options.command,
			background,
			...(options.inputRequired && { inputRequired: true }),
		},
		responseType: 'open_terminal_tab_result',
		json: options.json,
		fallbackError: 'Failed to open terminal tab',
		onSuccess: (result) => {
			if (options.json) {
				console.log(
					JSON.stringify({ success: true, sessionId, tabId: result.tabId ?? null, background })
				);
			} else {
				const where = background ? ' (background tab)' : '';
				console.log(
					options.command
						? `Terminal tab opened in Maestro${where}, running: ${options.command}`
						: `Terminal tab opened in Maestro${where}`
				);
				// Surface the id in plain output too - it's the handle for
				// `send-terminal --tab`, and agents shouldn't need --json to get it.
				if (result.tabId) console.log(`  Tab: ${result.tabId}`);
			}
		},
	});
}
