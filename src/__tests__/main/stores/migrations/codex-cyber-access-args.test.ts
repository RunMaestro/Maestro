import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../../main/stores/getters', () => ({
	getSessionsStore: vi.fn(),
}));
vi.mock('../../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { migrateCodexCyberAccessArgs } from '../../../../main/stores/migrations/codex-cyber-access-args';
import { getSessionsStore } from '../../../../main/stores/getters';

const mockedGetSessionsStore = vi.mocked(getSessionsStore);

function makeStore(initial: Record<string, any> = {}) {
	const data: Record<string, any> = { ...initial };
	return {
		data,
		get: vi.fn((key: string, fallback?: any) => (key in data ? data[key] : fallback)),
		set: vi.fn((key: string, value: any) => {
			data[key] = value;
		}),
	};
}

describe('migrateCodexCyberAccessArgs', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('moves the legacy flag into the typed field and strips it from custom args', () => {
		const store = makeStore({
			sessions: [
				// The shape three production agents had on 2026-12-15.
				{
					id: 'a',
					toolType: 'codex',
					name: 'Mahla',
					customArgs: '--cyber-access-program daybreak_blue',
				},
				{
					id: 'b',
					toolType: 'codex',
					name: 'Mixed',
					customArgs: '--search --cyber-access-program=standard --foo',
				},
				// Not Codex: left alone even if the text is there.
				{
					id: 'c',
					toolType: 'claude-code',
					name: 'Claude',
					customArgs: '--cyber-access-program x',
				},
				// No flag: untouched.
				{ id: 'd', toolType: 'codex', name: 'Plain', customArgs: '--search' },
			],
		});
		mockedGetSessionsStore.mockReturnValue(store as any);

		migrateCodexCyberAccessArgs();

		const [a, b, c, d] = store.data.sessions;
		expect(a.cyberAccessProgram).toBe('daybreak_blue');
		expect('customArgs' in a).toBe(false);
		expect(b.cyberAccessProgram).toBe('standard');
		expect(b.customArgs).toBe('--search --foo');
		expect(c.customArgs).toBe('--cyber-access-program x');
		expect(c.cyberAccessProgram).toBeUndefined();
		expect(d).toEqual({ id: 'd', toolType: 'codex', name: 'Plain', customArgs: '--search' });
	});

	it('keeps an already-set typed field and still strips the stale flag', () => {
		const store = makeStore({
			sessions: [
				{
					id: 'a',
					toolType: 'codex',
					name: 'Set',
					cyberAccessProgram: 'daybreak_red',
					customArgs: '--cyber-access-program daybreak_blue',
				},
			],
		});
		mockedGetSessionsStore.mockReturnValue(store as any);

		migrateCodexCyberAccessArgs();

		expect(store.data.sessions[0].cyberAccessProgram).toBe('daybreak_red');
		expect('customArgs' in store.data.sessions[0]).toBe(false);
	});

	it('drops a value Codex does not accept along with the flag', () => {
		const store = makeStore({
			sessions: [
				{ id: 'a', toolType: 'codex', name: 'Bad', customArgs: '--cyber-access-program purple' },
			],
		});
		mockedGetSessionsStore.mockReturnValue(store as any);

		migrateCodexCyberAccessArgs();

		expect(store.data.sessions[0].cyberAccessProgram).toBeUndefined();
		expect('customArgs' in store.data.sessions[0]).toBe(false);
	});

	it('writes nothing when no agent carries the flag', () => {
		const store = makeStore({
			sessions: [{ id: 'a', toolType: 'codex', name: 'Plain', customArgs: '--search' }],
		});
		mockedGetSessionsStore.mockReturnValue(store as any);

		migrateCodexCyberAccessArgs();

		expect(store.set).not.toHaveBeenCalled();
	});
});
