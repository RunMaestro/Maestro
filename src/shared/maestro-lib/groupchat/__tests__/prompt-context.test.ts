import { describe, expect, it } from 'vitest';
import {
	buildResumedModeratorTurnPrompt,
	buildResumedSynthesisTurnPrompt,
	formatDeltaHistory,
	sliceMessageForParticipant,
	stripUnusedAutoRunBoilerplate,
} from '../prompt-context';
import type { GroupChatParticipant } from '../types';

const makeParticipant = (name: string, sourceSessionId?: string): GroupChatParticipant => ({
	name,
	agentId: 'claude-code',
	sessionId: `sess-${name}`,
	addedAt: 1,
	...(sourceSessionId ? { sourceSessionId } : {}),
});

describe('prompt-context helpers', () => {
	describe('sliceMessageForParticipant', () => {
		const participants = [
			makeParticipant('Backend', '11111111-1111-4111-8111-111111111111'),
			makeParticipant('Frontend', '22222222-2222-4222-8222-222222222222'),
			makeParticipant('QA Bot', '33333333-3333-4333-8333-333333333333'),
		];

		it('drops blocks directed exclusively at other participants while keeping shared framing', () => {
			const handoff = [
				'We are preparing release 2.4. Keep changes minimal.',
				'@Backend please fix the 500 error in /api/login.',
				'@Frontend tighten the spacing on LoginButton.tsx.',
				'@QA-Bot verify both fixes after merge.',
			].join('\n\n');

			const backendSlice = sliceMessageForParticipant(handoff, 'Backend', participants);
			expect(backendSlice).toContain('We are preparing release 2.4.');
			expect(backendSlice).toContain('@Backend please fix the 500 error');
			expect(backendSlice).not.toContain('LoginButton.tsx');
			expect(backendSlice).not.toContain('@QA-Bot');

			const qaSlice = sliceMessageForParticipant(handoff, 'QA Bot', participants);
			expect(qaSlice).toContain('We are preparing release 2.4.');
			expect(qaSlice).toContain('@QA-Bot verify both fixes');
			expect(qaSlice).not.toContain('/api/login');
		});

		it('splits bullet lists where each bullet starts with a distinct @mention', () => {
			const handoff = [
				'Parallel review tasks:',
				'- @Backend check SQL migrations\n  Include rollback verification',
				'- @Frontend audit dark mode contrast',
			].join('\n');

			const backendSlice = sliceMessageForParticipant(handoff, 'Backend', participants);
			expect(backendSlice).toContain('Parallel review tasks:');
			expect(backendSlice).toContain('check SQL migrations');
			expect(backendSlice).toContain('Include rollback verification');
			expect(backendSlice).not.toContain('dark mode contrast');
		});

		it('preserves joint single-paragraph instructions untouched', () => {
			const handoff = '@Backend and @Frontend please review the shared OpenAPI schema together.';
			expect(sliceMessageForParticipant(handoff, 'Backend', participants)).toBe(handoff);
			expect(sliceMessageForParticipant(handoff, 'Frontend', participants)).toBe(handoff);
		});

		it('returns the message untouched when only one participant is mentioned', () => {
			const handoff = 'Quick task:\n\n@Backend run unit tests.\n\nReport exact counts.';
			expect(sliceMessageForParticipant(handoff, 'Backend', participants)).toBe(handoff);
		});

		it('preserves shared warnings that merely reference another participant mid-sentence', () => {
			const handoff = [
				'For everyone: keep the API contract from @Backend unchanged.',
				'@Backend fix auth.ts token refresh.',
				'@Frontend update the login form validation.',
			].join('\n\n');

			const frontendSlice = sliceMessageForParticipant(handoff, 'Frontend', participants);
			expect(frontendSlice).toContain(
				'For everyone: keep the API contract from @Backend unchanged.'
			);
			expect(frontendSlice).toContain('@Frontend update the login form validation.');
			expect(frontendSlice).not.toContain('fix auth.ts token refresh.');
		});

		it('preserves unindented shared trailing constraints after adjacent mention-led lines', () => {
			const handoff = [
				'@Backend migrate the authentication schema.',
				'@Frontend update the login form.',
				'Both agents: do not commit, push, or touch production.',
			].join('\n');

			const backendSlice = sliceMessageForParticipant(handoff, 'Backend', participants);
			expect(backendSlice).toContain('migrate the authentication schema.');
			expect(backendSlice).toContain('Both agents: do not commit, push, or touch production.');
			expect(backendSlice).not.toContain('update the login form.');

			const frontendSlice = sliceMessageForParticipant(handoff, 'Frontend', participants);
			expect(frontendSlice).toContain('update the login form.');
			expect(frontendSlice).toContain('Both agents: do not commit, push, or touch production.');
			expect(frontendSlice).not.toContain('migrate the authentication schema.');
		});

		it('does not split fenced code decorators or email/path @ tokens as assignments', () => {
			const handoff = [
				'@Backend validate this fixture and notify support@Frontend or /@Frontend:',
				'```python',
				'class Example:',
				'    @Frontend',
				'    def example(self):',
				'        pass',
				'```',
				'',
				'@Frontend review the CSS.',
			].join('\n');

			const backendSlice = sliceMessageForParticipant(handoff, 'Backend', participants);
			expect(backendSlice).toContain('def example(self):');
			expect(backendSlice).toContain('```');
			expect(backendSlice).toContain('support@Frontend');
			expect(backendSlice).not.toContain('review the CSS.');

			const frontendSlice = sliceMessageForParticipant(handoff, 'Frontend', participants);
			expect(frontendSlice).toContain('review the CSS.');
			expect(frontendSlice).not.toContain('def example(self):');
		});

		it('preserves unindented shared trailing restrictions even when assignments are blank-line separated', () => {
			const handoff = [
				'@Backend implement the database migration.',
				'',
				'@Frontend update the settings page.',
				'Both agents: do not commit, push, or deploy.',
			].join('\n');

			const backendSlice = sliceMessageForParticipant(handoff, 'Backend', participants);
			expect(backendSlice).toContain('implement the database migration.');
			expect(backendSlice).toContain('Both agents: do not commit, push, or deploy.');
			expect(backendSlice).not.toContain('update the settings page.');

			const frontendSlice = sliceMessageForParticipant(handoff, 'Frontend', participants);
			expect(frontendSlice).toContain('update the settings page.');
			expect(frontendSlice).toContain('Both agents: do not commit, push, or deploy.');
			expect(frontendSlice).not.toContain('implement the database migration.');
		});

		it('keeps nested mention sub-bullets attached to their parent assignment', () => {
			const handoff = [
				'- @Backend coordinate the migration:',
				'  - @Frontend must approve the schema before deployment.',
				'  - Wait for that approval.',
				'- @Frontend review the proposed schema.',
			].join('\n');

			const backendSlice = sliceMessageForParticipant(handoff, 'Backend', participants);
			expect(backendSlice).toContain('coordinate the migration');
			expect(backendSlice).toContain('@Frontend must approve the schema before deployment.');
			expect(backendSlice).toContain('Wait for that approval.');
			expect(backendSlice).not.toContain('review the proposed schema.');
		});

		it('keeps task bullet lists attached to their non-list mention headers (adjacent and blank-line separated)', () => {
			const adjacent = [
				'@Backend please:',
				'- Add the endpoint',
				'- Delete the legacy table',
				'',
				'@Frontend please:',
				'- Build the form',
				'- Remove the old page',
			].join('\n');

			const backendAdj = sliceMessageForParticipant(adjacent, 'Backend', participants);
			expect(backendAdj).toContain('Add the endpoint');
			expect(backendAdj).toContain('Delete the legacy table');
			expect(backendAdj).not.toContain('Build the form');
			expect(backendAdj).not.toContain('Remove the old page');

			const frontendAdj = sliceMessageForParticipant(adjacent, 'Frontend', participants);
			expect(frontendAdj).toContain('Build the form');
			expect(frontendAdj).toContain('Remove the old page');
			expect(frontendAdj).not.toContain('Add the endpoint');
			expect(frontendAdj).not.toContain('Delete the legacy table');

			const blankSeparated = [
				'@Backend: do the following.',
				'',
				'1. Drop table X',
				'',
				'@Frontend: update CSS.',
			].join('\n');

			const frontendBlank = sliceMessageForParticipant(blankSeparated, 'Frontend', participants);
			expect(frontendBlank).toContain('update CSS.');
			expect(frontendBlank).not.toContain('Drop table X');

			const headingAmbiguous = [
				'### @Backend',
				'',
				'Implement the endpoint and update the schema.',
				'',
				'### @Frontend',
				'',
				'Update the button.',
			].join('\n');
			// Ambiguous plain prose under headings falls back safely to full message
			expect(sliceMessageForParticipant(headingAmbiguous, 'Frontend', participants)).toBe(
				headingAmbiguous
			);
		});
	});

	describe('stripUnusedAutoRunBoilerplate', () => {
		const continuationTemplate = [
			'## Recent Chat History:',
			'{{HISTORY_CONTEXT}}',
			'',
			'## Moderator Request:',
			'{{MESSAGE}}',
			'',
			'## Auto Run Document Format',
			'Checkbox rules here...',
			'',
			'## Running Auto Run Documents and Playbooks',
			'CLI playbook instructions here...',
		].join('\n');

		it('strips Auto Run sections when no folder is configured and the message does not mention Auto Run', () => {
			const result = stripUnusedAutoRunBoilerplate(continuationTemplate, {
				hasAutoRunFolder: false,
				message: 'Check why auth tests fail.',
			});
			expect(result).toContain('{{HISTORY_CONTEXT}}');
			expect(result).toContain('{{MESSAGE}}');
			expect(result).not.toContain('Auto Run Document Format');
			expect(result).not.toContain('Running Auto Run Documents');
		});

		it('preserves Auto Run sections when the participant has an Auto Run folder', () => {
			const result = stripUnusedAutoRunBoilerplate(continuationTemplate, {
				hasAutoRunFolder: true,
				message: 'Check why auth tests fail.',
			});
			expect(result).toContain('Auto Run Document Format');
			expect(result).toContain('Running Auto Run Documents');
		});

		it('preserves Auto Run sections when the moderator message mentions playbooks or autorun', () => {
			const singular = stripUnusedAutoRunBoilerplate(continuationTemplate, {
				hasAutoRunFolder: false,
				message: 'Please run the release playbook next.',
			});
			expect(singular).toContain('Auto Run Document Format');
			expect(singular).toContain('Running Auto Run Documents');

			const plural = stripUnusedAutoRunBoilerplate(continuationTemplate, {
				hasAutoRunFolder: false,
				message: 'List the available playbooks.',
			});
			expect(plural).toContain('Auto Run Document Format');
			expect(plural).toContain('Running Auto Run Documents');
		});
	});

	describe('resumed moderator delta prompts', () => {
		it('formats only unseen messages past the watermark', () => {
			const history = [
				{ timestamp: '1', from: 'user', content: 'old 1' },
				{ timestamp: '2', from: 'moderator', content: 'old 2' },
				{ timestamp: '3', from: 'Backend', content: 'new reply' },
			];
			const delta = formatDeltaHistory(history, 2, 10);
			expect(delta).toBe('[Backend]: new reply');
		});

		it('builds a compact resumed routing prompt preserving routing protocol without static system bloat', () => {
			const prompt = buildResumedModeratorTurnPrompt({
				activeWorkflowSection: '',
				participantContext: '- @Backend (claude-code session)',
				availableSessionsContext: '',
				routingProtocol: '## Required Routing Protocol\nUse @AgentName.',
				deltaHistory: '[user]: check logs',
				moderatorRequest: 'check logs',
				imageContext: '',
				readOnly: false,
			});
			expect(prompt).toContain('## Required Routing Protocol');
			expect(prompt).toContain('## New Messages Since Your Last Turn:');
			expect(prompt).toContain('[user]: check logs');
			expect(prompt).not.toContain('You are a Group Chat Moderator in Maestro');
		});

		it('builds a compact resumed synthesis prompt with delta responses and self-contained reminder', () => {
			const prompt = buildResumedSynthesisTurnPrompt({
				activeWorkflowSection: '## Active Stage 2',
				participantContext: '- @Backend (claude-code session)',
				routingProtocol: '## Required Routing Protocol',
				deltaHistory: '[Backend]: All 42 checks passed.',
			});
			expect(prompt).toContain('## Active Stage 2');
			expect(prompt).toContain('All 42 checks passed.');
			expect(prompt).toContain('Do NOT include any !autorun directives');

			const autoRunStagePrompt = buildResumedSynthesisTurnPrompt({
				activeWorkflowSection: '## Active Auto Run Stage',
				synthesisInstructions: 'CUSTOM_SYNTHESIS_GUIDELINES',
				participantContext: '- @Backend (claude-code session)',
				routingProtocol: '## Required Routing Protocol',
				deltaHistory: '[Backend]: Prep done.',
				allowAutoRunDirective: true,
			});
			expect(autoRunStagePrompt).toContain('CUSTOM_SYNTHESIS_GUIDELINES');
			expect(autoRunStagePrompt).not.toContain('Do NOT include any !autorun directives');
		});
	});
});
