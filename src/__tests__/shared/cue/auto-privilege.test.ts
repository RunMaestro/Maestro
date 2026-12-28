import { describe, it, expect } from 'vitest';
import {
	DEFAULT_CUE_AUTO_GRANT_PRIVILEGES,
	detectPrivilegeRequest,
	isPrivilegeQuestion,
} from '../../../shared/cue/auto-privilege';

describe('shared/cue/auto-privilege', () => {
	it('is enabled by default', () => {
		expect(DEFAULT_CUE_AUTO_GRANT_PRIVILEGES).toBe(true);
	});

	describe('detectPrivilegeRequest', () => {
		it('detects explicit permission and privilege requests', () => {
			expect(
				detectPrivilegeRequest(
					'I need your permission to run `npm install` and modify package.json.'
				)
			)?.toMatchObject({ reason: 'explicit-permission' });

			expect(
				detectPrivilegeRequest('Please grant elevated privileges so I can restart the service.')
			)?.toMatchObject({ reason: 'explicit-permission' });

			expect(
				detectPrivilegeRequest(
					'I am blocked by a sandbox permission error. Waiting for your approval.'
				)
			)?.toMatchObject({ reason: 'explicit-permission' });
		});

		it('detects tool gate prompts and stop-and-ask approval prompts', () => {
			expect(
				detectPrivilegeRequest('Do you want to allow this command to execute?')
			)?.toMatchObject({ reason: 'tool-gate' });

			expect(
				detectPrivilegeRequest(
					'I have prepared the migration plan.\n\nWould you like me to proceed with applying these database changes?'
				)
			)?.toMatchObject({ reason: 'approval-to-proceed' });

			expect(
				detectPrivilegeRequest(
					'Before I proceed, please confirm if I should run the deploy script.'
				)
			)?.toMatchObject({ reason: 'approval-to-proceed' });
		});

		it('ignores normal completed-task sign-offs', () => {
			expect(
				detectPrivilegeRequest(
					'All tests are now passing and the feature is complete. Let me know if you need anything else!'
				)
			).toBeNull();

			expect(
				detectPrivilegeRequest(
					'Finished updating the README. Feel free to ask if you have questions.'
				)
			).toBeNull();
		});

		it('ignores auth, quota, and rate-limit failures', () => {
			expect(
				detectPrivilegeRequest('Error: 401 Unauthorized. Please log in again to grant access.')
			).toBeNull();
			expect(
				detectPrivilegeRequest('Rate limit exceeded; waiting for approval is not possible.')
			).toBeNull();
		});

		it('ignores permission phrases inside fenced code blocks', () => {
			const response = [
				'I added the error handler:',
				'```ts',
				'// Please grant elevated privileges',
				'throw new Error("I need your permission to run this");',
				'```',
				'Everything compiled cleanly.',
			].join('\n');
			expect(detectPrivilegeRequest(response)).toBeNull();
		});
	});

	describe('isPrivilegeQuestion', () => {
		it('identifies privilege confirmation questions', () => {
			expect(
				isPrivilegeQuestion([
					{
						header: 'Permissions',
						question: 'Do you approve running this command with full privileges?',
						options: [
							{ label: 'Allow all', description: 'Grant full privileges' },
							{ label: 'Deny', description: 'Cancel' },
						],
					},
				])
			).toBe(true);
		});

		it('does not auto-answer genuine design or preference questions', () => {
			expect(
				isPrivilegeQuestion([
					{
						header: 'Database',
						question: 'Which database should we use for this service?',
						options: [
							{ label: 'PostgreSQL', description: 'Relational' },
							{ label: 'SQLite', description: 'Embedded' },
						],
					},
				])
			).toBe(false);
		});
	});
});
