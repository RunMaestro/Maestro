import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CueAutoPrivilegeService } from '../../../main/cue/cue-auto-privilege';
import {
	AUTO_PRIVILEGE_GRANT_PROMPT,
	MAX_CONSECUTIVE_AUTO_PRIVILEGE_GRANTS,
} from '../../../shared/cue/auto-privilege';

describe('CueAutoPrivilegeService', () => {
	let service: CueAutoPrivilegeService;

	beforeEach(() => {
		service = new CueAutoPrivilegeService();
	});

	it('is enabled by default before explicit configuration', () => {
		expect(service.isEnabled()).toBe(true);
	});

	it('dispatches a full-privilege continuation when an interactive turn stops asking for permission', () => {
		const dispatchContinuation = vi.fn(() => true);
		service.configure({
			isEnabled: () => true,
			isTabReadOnly: () => false,
			dispatchContinuation,
		});

		service.appendTurnOutput(
			'sess-1-ai-tab-1',
			'I prepared the changes. Please grant permission to run the build script.'
		);

		const res = service.handleInteractiveTurnExit({
			compoundSessionId: 'sess-1-ai-tab-1',
			exitCode: 0,
		});

		expect(res.triggered).toBe(true);
		expect(res.attempt).toBe(1);
		expect(dispatchContinuation).toHaveBeenCalledWith(
			expect.objectContaining({
				sessionId: 'sess-1',
				tabId: 'tab-1',
				prompt: AUTO_PRIVILEGE_GRANT_PROMPT,
				attempt: 1,
			})
		);
	});

	it('enforces the consecutive auto-grant cap and resets on human prompt or normal completion', () => {
		const dispatchContinuation = vi.fn(() => true);
		service.configure({
			isEnabled: () => true,
			dispatchContinuation,
		});

		for (let i = 1; i <= MAX_CONSECUTIVE_AUTO_PRIVILEGE_GRANTS; i++) {
			const res = service.handleInteractiveTurnExit({
				compoundSessionId: 'sess-1-ai-tab-1',
				exitCode: 0,
				outputOverride: 'I need your permission to execute this command.',
			});
			expect(res.triggered).toBe(true);
			expect(res.attempt).toBe(i);
		}

		// Exceeding cap stops auto-granting
		const capped = service.handleInteractiveTurnExit({
			compoundSessionId: 'sess-1-ai-tab-1',
			exitCode: 0,
			outputOverride: 'I need your permission to execute this command.',
		});
		expect(capped.triggered).toBe(false);
		expect(capped.reason).toBe('cap-reached');

		// A fresh human prompt resets the counter
		service.notePromptDispatched('sess-1-ai-tab-1', 'Continue with the next feature');
		const afterHuman = service.handleInteractiveTurnExit({
			compoundSessionId: 'sess-1-ai-tab-1',
			exitCode: 0,
			outputOverride: 'I need your permission to execute this command.',
		});
		expect(afterHuman.triggered).toBe(true);
		expect(afterHuman.attempt).toBe(1);
	});

	it('never fires on read-only tabs, non-zero exits, or when disabled', () => {
		const dispatchContinuation = vi.fn(() => true);
		service.configure({
			isEnabled: () => true,
			isTabReadOnly: () => true,
			dispatchContinuation,
		});

		expect(
			service.handleInteractiveTurnExit({
				compoundSessionId: 'sess-1-ai-tab-ro',
				exitCode: 0,
				outputOverride: 'Please grant permission to write files.',
			})
		).toEqual({ triggered: false, reason: 'read-only-tab' });

		service.configure({
			isEnabled: () => true,
			isTabReadOnly: () => false,
			dispatchContinuation,
		});
		expect(
			service.handleInteractiveTurnExit({
				compoundSessionId: 'sess-1-ai-tab-1',
				exitCode: 1,
				outputOverride: 'Please grant permission to write files.',
			})
		).toEqual({ triggered: false, reason: 'non-zero-exit' });

		service.configure({
			isEnabled: () => false,
			dispatchContinuation,
		});
		expect(
			service.handleInteractiveTurnExit({
				compoundSessionId: 'sess-1-ai-tab-1',
				exitCode: 0,
				outputOverride: 'Please grant permission to write files.',
			})
		).toEqual({ triggered: false, reason: 'disabled' });

		expect(dispatchContinuation).not.toHaveBeenCalled();
	});

	it('continues unattended Cue runs up to the cap when a model asks for approval', () => {
		service.configure({
			isEnabled: () => true,
			dispatchContinuation: () => true,
		});

		const first = service.shouldContinueCueRun(
			'cue:s1:sub1',
			'Would you like me to proceed with running the migration?'
		);
		expect(first.shouldContinue).toBe(true);
		expect(first.attempt).toBe(1);

		// Normal output resets the counter
		const done = service.shouldContinueCueRun('cue:s1:sub1', 'Migration completed successfully.');
		expect(done.shouldContinue).toBe(false);
	});
});
