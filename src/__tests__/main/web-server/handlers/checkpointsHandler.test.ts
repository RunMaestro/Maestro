// Covers how the worktree checkpoint WebSocket handlers (behind `maestro-cli
// worktree checkpoint`) resolve an SSH agent's directory on the remote. It must
// match the renderer's `resolveGitRemoteCwd` (reported `remoteCwd`, then the
// configured `workingDirOverride`, then `cwd`), or the CLI checkpoints a
// different checkout than the Checkpoints modal does.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const sessions: Record<string, unknown>[] = [];
const createCheckpoint = vi.fn();

vi.mock('../../../../main/stores', () => ({
	getSessionsStore: () => ({ get: () => sessions }),
	getSshRemoteById: (id: string) => (id === 'remote-1' ? { id: 'remote-1', name: 'Box' } : null),
}));

vi.mock('../../../../main/git/checkpoints', () => ({
	createCheckpoint: (...args: unknown[]) => createCheckpoint(...args),
	deleteCheckpoint: vi.fn(),
	listCheckpoints: vi.fn(),
	restoreCheckpoint: vi.fn(),
}));

import { handleCheckpointCreate } from '../../../../main/web-server/handlers/messageHandlers/checkpoints';
import type {
	MessageHandlerContext,
	WebClient,
} from '../../../../main/web-server/handlers/messageHandlers/types';

function makeCtx(): MessageHandlerContext {
	return { send: vi.fn(), sendError: vi.fn() } as unknown as MessageHandlerContext;
}

const client = { id: 'client-1' } as unknown as WebClient;

async function targetFor(session: Record<string, unknown>) {
	sessions.splice(0, sessions.length, { id: 'agent-1', cwd: '/local/repo', ...session });
	await handleCheckpointCreate(makeCtx(), client, {
		type: 'worktree_checkpoint_create',
		sessionId: 'agent-1',
	});
	return createCheckpoint.mock.calls[0][0];
}

describe('worktree checkpoint handlers: SSH target', () => {
	beforeEach(() => {
		createCheckpoint.mockReset();
		createCheckpoint.mockResolvedValue({ success: true });
	});

	it("uses the agent's configured remote working-dir override", async () => {
		const target = await targetFor({
			sessionSshRemoteConfig: {
				enabled: true,
				remoteId: 'remote-1',
				workingDirOverride: '/srv/override',
			},
		});
		expect(target).toMatchObject({ cwd: '/local/repo', remoteCwd: '/srv/override' });
		expect(target.sshRemote).toMatchObject({ id: 'remote-1' });
	});

	it('prefers the remote path the agent reports over the override', async () => {
		const target = await targetFor({
			remoteCwd: '/srv/reported',
			sessionSshRemoteConfig: {
				enabled: true,
				remoteId: 'remote-1',
				workingDirOverride: '/srv/override',
			},
		});
		expect(target.remoteCwd).toBe('/srv/reported');
	});

	it('falls back to cwd when the agent has neither', async () => {
		const target = await targetFor({
			sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
		});
		expect(target.remoteCwd).toBe('/local/repo');
	});
});
