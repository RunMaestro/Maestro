// Variables another computer sends with a `!command` can be secrets: they wait in the main process
// and never reach the window that starts the command.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ipcMain } from 'electron';

vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron()
);

const isWebContentsAvailable = vi.fn((_window: unknown) => true);
vi.mock('../../../../main/utils/safe-send', () => ({
	isWebContentsAvailable: (window: unknown) => isWebContentsAvailable(window),
}));

import { takeShellRunEnv } from '../../../../main/utils/shell-run-env';
import { registerTabCallbacks } from '../../../../main/web-server/callbacks/tabCallbacks';
import type {
	ChatShellCommandRequest,
	ChatShellCommandResult,
} from '../../../../shared/chatShellCommands';

type ChatShellCallback = (request: ChatShellCommandRequest) => Promise<ChatShellCommandResult>;

const send = vi.fn((...args: unknown[]) => {
	const listener = vi.mocked(ipcMain.on).mock.calls.find(([ch]) => ch === args.at(-1))?.[1];
	listener?.({ sender: webContents } as never, { success: true, run: { runId: 'r1' } });
});
const webContents = { send };

function callback(): ChatShellCallback {
	let registered: ChatShellCallback | undefined;
	registerTabCallbacks(
		{
			registerCallbacks: (partial: { chatShellCommand?: ChatShellCallback }) => {
				registered ??= partial.chatShellCommand;
			},
		} as never,
		{ getMainWindow: () => ({ webContents }) as never, getWindowForSession: () => null }
	);
	return registered!;
}

const run: ChatShellCommandRequest = {
	action: 'run',
	sessionId: 'a1',
	command: 'make',
	env: { TOKEN: 'secret' },
};

describe('chat shell callback', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		isWebContentsAvailable.mockReturnValue(true);
	});

	it('keeps the variables in main under the run id, for that run once', async () => {
		await callback()({ ...run, runId: 'r1' });
		expect(JSON.stringify(send.mock.calls)).not.toContain('secret');
		expect(takeShellRunEnv('other')).toBeUndefined();
		expect(takeShellRunEnv('r1')).toEqual({ TOKEN: 'secret' });
		expect(takeShellRunEnv('r1')).toBeUndefined();
	});

	it('names a run that has no id, so its variables still find it', async () => {
		await callback()(run);
		const { runId } = send.mock.calls[0][1] as ChatShellCommandRequest;
		expect(takeShellRunEnv(runId)).toEqual({ TOKEN: 'secret' });
	});

	it('says that nothing ran when no window can take the command', async () => {
		isWebContentsAvailable.mockReturnValue(false);
		expect(await callback()(run)).toMatchObject({ success: false, code: 'DISPATCH_REFUSED' });
		expect(send).not.toHaveBeenCalled();
	});
});
