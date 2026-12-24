/**
 * Importing a CLI session keeps only each message's text and images, so its transcript reads must
 * ask for text only: a long Codex session carries tens of MB of tool output (#2136).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OmpRecentSessionCandidate } from '../../../shared/ompWorkbench';

vi.mock('../../../renderer/stores/notificationStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/stores/notificationStore')>()),
	notifyToast: vi.fn(),
}));

vi.mock('../../../renderer/utils/runtimeContext', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/utils/runtimeContext')>()),
	isWebDesktop: vi.fn(() => false),
}));

import { importRecentSessionsAsThreads } from '../../../renderer/services/ompSessionImporter';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { isWebDesktop } from '../../../renderer/utils/runtimeContext';

const CANDIDATE: OmpRecentSessionCandidate = {
	provider: 'codex',
	sessionId: 'sess-1',
	cwd: '/repo',
	title: 'Refactor',
	firstMessage: 'Run the tests.',
	messageCount: 2,
	modifiedAt: 2,
	createdAt: 1,
};

const message = (uuid: string, content: string) => ({
	type: 'assistant',
	role: 'assistant',
	content,
	timestamp: '2026-12-18T10:00:00.000Z',
	uuid,
});

const read = vi.fn();
const importedTexts = () =>
	useSessionStore.getState().sessions[0].aiTabs[0].logs.map((log) => log.text);

beforeEach(() => {
	vi.clearAllMocks();
	read.mockReset();
	vi.mocked(isWebDesktop).mockReturnValue(false);
	(window.maestro.agentSessions as unknown as Record<string, unknown>).read = read;
	useSessionStore.setState({ sessions: [] });
});

describe('importRecentSessionsAsThreads', () => {
	it('reads the transcript as text only', async () => {
		read.mockResolvedValue({
			messages: [message('m1', 'Ran the tests.')],
			total: 1,
			hasMore: false,
		});

		await importRecentSessionsAsThreads([CANDIDATE]);

		expect(read.mock.calls).toEqual([
			['codex', '/repo', 'sess-1', { offset: 0, limit: 500, omitToolUse: true }],
		]);
		expect(importedTexts()).toEqual(['Ran the tests.']);
	});

	it('keeps the wider second read in the browser text only too', async () => {
		vi.mocked(isWebDesktop).mockReturnValue(true);
		read
			.mockResolvedValueOnce({ messages: [message('m2', 'Done.')], total: 90, hasMore: true })
			.mockResolvedValueOnce({
				messages: [message('m1', 'Ran the tests.'), message('m2', 'Done.')],
				total: 90,
				hasMore: false,
			});

		await importRecentSessionsAsThreads([CANDIDATE]);

		expect(read.mock.calls.map((call) => call[3])).toEqual([
			{ offset: 0, limit: 60, omitToolUse: true },
			{ offset: 0, limit: 240, omitToolUse: true },
		]);
		expect(importedTexts()).toEqual(['Ran the tests.', 'Done.']);
	});
});
