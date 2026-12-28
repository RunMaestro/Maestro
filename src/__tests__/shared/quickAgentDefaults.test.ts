import { describe, it, expect } from 'vitest';
import {
	DEFAULT_WORKING_FOLDER,
	deriveAgentNameFromPrompt,
	deriveQuickAgentDefaults,
	slugifyAgentFolder,
} from '../../shared/quickAgentDefaults';

describe('quickAgentDefaults', () => {
	it('derives a clean display name and slug from a prompt', () => {
		const result = deriveQuickAgentDefaults({
			prompt: 'Build a personal budget tracker app with interactive charts.',
			baseWorkingFolder: DEFAULT_WORKING_FOLDER,
			existingSessions: [],
			homeDir: '/Users/alice',
		});

		expect(result.name).toBe('Build a personal budget tracker app');
		expect(result.slug).toBe('build-a-personal-budget-tracker-app');
		expect(result.workingDir).toBe('~/Maestro/build-a-personal-budget-tracker-app');
	});

	it('falls back to numbered Agent names and folders when prompt is empty', () => {
		const first = deriveQuickAgentDefaults({
			prompt: '   ',
			existingSessions: [],
			homeDir: '/Users/alice',
		});
		expect(first).toEqual({
			name: 'Agent 1',
			slug: 'agent-1',
			workingDir: '~/Maestro/agent-1',
		});

		const second = deriveQuickAgentDefaults({
			prompt: '',
			existingSessions: [{ name: 'Agent 1', cwd: '/Users/alice/Maestro/agent-1' }],
			homeDir: '/Users/alice',
		});
		expect(second).toEqual({
			name: 'Agent 2',
			slug: 'agent-2',
			workingDir: '~/Maestro/agent-2',
		});
	});

	it('deduplicates colliding names and directories against existing sessions', () => {
		const result = deriveQuickAgentDefaults({
			prompt: 'Fix login bug',
			baseWorkingFolder: '/Users/alice/Work',
			existingSessions: [{ name: 'Fix login bug', cwd: '/Users/alice/Work/fix-login-bug' }],
			homeDir: '/Users/alice',
		});

		expect(result.name).toBe('Fix login bug (2)');
		expect(result.slug).toBe('fix-login-bug-2');
		expect(result.workingDir).toBe('/Users/alice/Work/fix-login-bug-2');
	});

	it('strips markdown prefixes and punctuation cleanly', () => {
		expect(deriveAgentNameFromPrompt('# - Refactor auth middleware!\nSecond line')).toBe(
			'Refactor auth middleware'
		);
		expect(slugifyAgentFolder('Café / Auth: v2.0!')).toBe('cafe-auth-v2-0');
	});
});
