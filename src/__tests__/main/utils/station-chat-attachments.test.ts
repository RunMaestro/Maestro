import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { open } from 'node:fs/promises';
import { getLiveSessions, getSshRemoteById } from '../../../main/stores/getters';
import { uploadChatAttachmentRemote } from '../../../main/utils/remote-fs';
import {
	stationAttachmentTarget,
	uploadStationChatAttachments,
} from '../../../main/utils/station-chat-attachments';

vi.mock('node:fs/promises', async (importOriginal) => ({
	...(await importOriginal<typeof import('node:fs/promises')>()),
	open: vi.fn(),
}));
vi.mock('../../../main/stores/getters', () => ({
	getLiveSessions: vi.fn(),
	getSshRemoteById: vi.fn(),
}));
vi.mock('../../../main/utils/remote-fs', () => ({ uploadChatAttachmentRemote: vi.fn() }));

describe('station chat attachments', () => {
	const remote = {
		id: 'ssh-1',
		name: 'Station',
		host: 'station',
		port: 22,
		username: 'test',
		enabled: true,
	};

	beforeEach(() => {
		vi.resetAllMocks();
		vi.mocked(getSshRemoteById).mockReturnValue(remote);
		vi.mocked(getLiveSessions).mockReturnValue([
			{
				id: 'agent',
				name: 'Station agent',
				toolType: 'codex',
				cwd: '/local/cwd',
				projectRoot: '/local/placeholder',
				liftedTo: { peer: 'station', agentId: 'host-agent', at: 1, hostRemoteId: 'ssh-1' },
				sessionSshRemoteConfig: {
					enabled: true,
					remoteId: 'ssh-1',
					workingDirOverride: '/station/project',
				},
			},
		]);
	});

	it('uses the enabled SSH override for the project of a reused hosted agent', () => {
		expect(stationAttachmentTarget('agent')).toMatchObject({
			remote,
			projectRoot: '/station/project',
		});
	});

	it('refuses an unmentionable project destination before uploading the file', async () => {
		const target = { ...stationAttachmentTarget('agent'), projectRoot: "/home/o'connor/project" };
		const result = await uploadStationChatAttachments(
			{ sessionId: 'agent', tabId: 'tab', files: [path.resolve('report".pdf')] },
			'project',
			target
		);
		expect(uploadChatAttachmentRemote).not.toHaveBeenCalled();
		expect(result.errors).toEqual([expect.stringContaining('project path cannot be inserted')]);
	});

	it('reports copied paths that cannot round-trip through the mention parser', async () => {
		vi.mocked(open).mockResolvedValue({
			stat: async () => ({ isFile: () => true, size: 0 }),
			read: async () => ({ bytesRead: 0 }),
			close: async () => {},
		} as Awaited<ReturnType<typeof open>>);
		const unmentionable = `/home/o'connor/project/report"draft.pdf`;
		const valid = "/home/o'connor/project/notes.pdf";
		vi.mocked(uploadChatAttachmentRemote)
			.mockResolvedValueOnce({ success: true, data: unmentionable })
			.mockResolvedValueOnce({ success: true, data: valid });

		const result = await uploadStationChatAttachments(
			{
				sessionId: 'agent',
				tabId: 'tab',
				files: [path.resolve('report.pdf'), path.resolve('notes.pdf')],
			},
			'temporary',
			stationAttachmentTarget('agent')
		);

		expect(result.paths).toEqual([valid]);
		expect(result.errors).toEqual([expect.stringContaining(`uploaded to ${unmentionable}`)]);
	});
});
