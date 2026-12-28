import { describe, it, expect } from 'vitest';
import {
	DEFAULT_WORKING_FOLDER,
	buildWorkspaceSuggestionPrompt,
	deriveAgentNameFromPrompt,
	deriveQuickAgentDefaults,
	matchExistingFolderFromPrompt,
	parseAgentWorkspaceSuggestion,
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

	describe('parseAgentWorkspaceSuggestion', () => {
		it('parses AI JSON for a new project and places it inside baseWorkingFolder', () => {
			const raw =
				'```json\n{"name":"Budget Tracker App","folder":"budget-tracker","existingPath":null}\n```';
			const result = parseAgentWorkspaceSuggestion(raw, {
				baseWorkingFolder: '/Users/alice/Maestro',
				candidateFolders: [],
				existingSessions: [],
				homeDir: '/Users/alice',
			});

			expect(result).toEqual({
				name: 'Budget Tracker App',
				workingDir: '/Users/alice/Maestro/budget-tracker',
				matchedExisting: false,
				source: 'ai',
			});
		});

		it('accepts an existingPath when it matches a real scanned candidate folder', () => {
			const raw =
				'Sure! {"name":"Corva Web Frontend Test","folder":"corva-web-frontend","existingPath":"/Users/alice/dev/corva-web-frontend"}';
			const result = parseAgentWorkspaceSuggestion(raw, {
				baseWorkingFolder: '/Users/alice/Maestro',
				candidateFolders: ['/Users/alice/dev/corva-web-frontend', '/Users/alice/Maestro/other'],
				existingSessions: [],
				homeDir: '/Users/alice',
			});

			expect(result).toEqual({
				name: 'Corva Web Frontend Test',
				workingDir: '/Users/alice/dev/corva-web-frontend',
				matchedExisting: true,
				source: 'ai',
			});
		});

		it('ignores hallucinated existingPath values not present in candidateFolders', () => {
			const raw =
				'{"name":"Corva Frontend","folder":"corva-frontend","existingPath":"/etc/made-up-dir"}';
			const result = parseAgentWorkspaceSuggestion(raw, {
				baseWorkingFolder: '/Users/alice/Maestro',
				candidateFolders: ['/Users/alice/Maestro/other'],
				existingSessions: [],
				homeDir: '/Users/alice',
			});

			expect(result).toEqual({
				name: 'Corva Frontend',
				workingDir: '/Users/alice/Maestro/corva-frontend',
				matchedExisting: false,
				source: 'ai',
			});
		});

		it('includes candidate folders and base folder in the AI prompt', () => {
			const prompt = buildWorkspaceSuggestionPrompt({
				prompt: 'In Corva Web Frontend create a test',
				baseWorkingFolder: '/Users/alice/Maestro',
				candidateFolders: ['/Users/alice/dev/corva-web-frontend'],
				existingNames: ['Existing Agent'],
			});
			expect(prompt).toContain('/Users/alice/dev/corva-web-frontend');
			expect(prompt).toContain('/Users/alice/Maestro');
			expect(prompt).toContain('In Corva Web Frontend create a test');
		});
	});

	describe('matchExistingFolderFromPrompt', () => {
		it('synchronously matches an existing folder mentioned in the prompt', () => {
			const match = matchExistingFolderFromPrompt(
				'In Corva Web Frontend create a test PR that uses auto-ship',
				['/Users/alice/dev/api', '/Users/alice/dev/corva-web-frontend', '/Users/alice/Maestro/test']
			);
			expect(match).toBe('/Users/alice/dev/corva-web-frontend');
		});

		it('returns null when no candidate folder matches', () => {
			const match = matchExistingFolderFromPrompt('Build a brand new budget tracker', [
				'/Users/alice/dev/corva-web-frontend',
			]);
			expect(match).toBeNull();
		});
	});
});
