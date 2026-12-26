import { describe, expect, it } from 'vitest';
import type { Session } from '../../../renderer/types';
import { lastDefaultModel } from '../../../renderer/utils/lastDefaultModel';

const thread = (id: string, at: number, model: string | undefined, extra: object = {}) =>
	({
		id,
		toolType: 'claude-code',
		aiTabs: [
			{
				id: `${id}-tab`,
				lastReportedModel: model,
				logs: [{ id: `${id}-log`, timestamp: at, source: 'stdout', text: 'Done' }],
			},
		],
		...extra,
	}) as unknown as Session;

describe('lastDefaultModel', () => {
	const fresh = thread('fresh', 0, undefined);

	it('takes the most recent model a comparable thread reported', () => {
		const sessions = [fresh, thread('old', 10, 'sonnet'), thread('new', 20, 'opus')];
		expect(lastDefaultModel(sessions, fresh)).toBe('opus');
	});

	it('takes the model of the chat that ran last, not of the last chat', () => {
		const two = thread('two', 100, 'sonnet');
		two.aiTabs.unshift(...thread('newer', 200, 'opus').aiTabs);
		expect(lastDefaultModel([fresh, two, thread('other', 150, 'haiku')], fresh)).toBe('opus');
	});

	it('ignores a model someone picked, another provider, and another computer', () => {
		const picked = thread('picked', 50, 'haiku', { customModel: 'haiku' });
		const codex = thread('codex', 60, 'gpt-5', { toolType: 'codex' });
		const remote = thread('remote', 70, 'opus', {
			sessionSshRemoteConfig: { enabled: true, remoteId: 'build-box' },
		});
		expect(lastDefaultModel([fresh, picked, codex, remote], fresh)).toBeUndefined();
	});
});
