import { describe, expect, it } from 'vitest';
import {
	buildResumedModeratorTurnPrompt,
	buildResumedSynthesisTurnPrompt,
	formatDeltaHistory,
	scopeMessageForParticipant,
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
	describe('scopeMessageForParticipant', () => {
		const participants = [
			makeParticipant('Backend', '11111111-1111-4111-8111-111111111111'),
			makeParticipant('Frontend', '22222222-2222-4222-8222-222222222222'),
			makeParticipant('QA Bot', '33333333-3333-4333-8333-333333333333'),
		];

		it('never detaches plain prose under another agent mention (keeps full handoff + focus line)', () => {
			const handoff = [
				'@Backend: implement the API.',
				'Drop the legacy orders table first.',
				'',
				'@Frontend: implement the form.',
			].join('\n');

			const frontendScoped = scopeMessageForParticipant(handoff, 'Frontend', participants);
			expect(frontendScoped.startsWith('Focus on the request addressed to @Frontend below')).toBe(
				true
			);
			expect(frontendScoped.endsWith(`\n\n${handoff}`)).toBe(true);
			// The destructive step stays directly under @Backend:, never orphaned at the top for Frontend
			expect(frontendScoped).toContain(
				'@Backend: implement the API.\nDrop the legacy orders table first.'
			);

			const backendScoped = scopeMessageForParticipant(handoff, 'Backend', participants);
			expect(backendScoped.startsWith('Focus on the request addressed to @Backend below')).toBe(
				true
			);
			expect(backendScoped.endsWith(`\n\n${handoff}`)).toBe(true);
		});

		it('preserves cross-agent API contracts while focusing each participant on its own mention', () => {
			const handoff = [
				'@Backend: add POST /v2/orders returning {id}.',
				'',
				'@Frontend: build the form against that endpoint.',
			].join('\n');

			const frontendScoped = scopeMessageForParticipant(handoff, 'Frontend', participants);
			expect(frontendScoped.startsWith('Focus on the request addressed to @Frontend below')).toBe(
				true
			);
			expect(frontendScoped).toContain('POST /v2/orders returning {id}');
			expect(frontendScoped).toContain('@Frontend: build the form against that endpoint.');
			expect(frontendScoped.endsWith(`\n\n${handoff}`)).toBe(true);
		});

		it('formats both display name and mention alias when a participant name contains spaces', () => {
			const handoff = [
				'@Backend please fix the 500 error in /api/login.',
				'@QA-Bot verify the fix after merge.',
			].join('\n\n');

			const qaScoped = scopeMessageForParticipant(handoff, 'QA Bot', participants);
			expect(qaScoped.startsWith('Focus on the request addressed to QA Bot (@QA-Bot) below')).toBe(
				true
			);
			expect(qaScoped.endsWith(`\n\n${handoff}`)).toBe(true);
		});

		it('returns the message untouched when only one participant is mentioned', () => {
			const handoff = 'Quick task:\n\n@Backend run unit tests.\n\nReport exact counts.';
			expect(scopeMessageForParticipant(handoff, 'Backend', participants)).toBe(handoff);
		});

		it('ignores fenced code decorators and email/path @ tokens when counting addressed participants', () => {
			const handoff = [
				'@Backend validate this fixture and notify support@Frontend or /@Frontend:',
				'```python',
				'class Example:',
				'    @Frontend',
				'    def example(self):',
				'        pass',
				'```',
			].join('\n');

			// Only @Backend is actually addressed outside code fences and emails -> untouched
			expect(scopeMessageForParticipant(handoff, 'Backend', participants)).toBe(handoff);
		});

		it('includes the matched GUID or renamed session token in the focus line', () => {
			const guidHandoff = [
				'@11111111-1111-4111-8111-111111111111 update the API schema.',
				'@22222222-2222-4222-8222-222222222222 update the form.',
			].join('\n\n');

			const backendGuid = scopeMessageForParticipant(guidHandoff, 'Backend', participants);
			expect(
				backendGuid.startsWith(
					'Focus on the request addressed to Backend (@11111111-1111-4111-8111-111111111111) below'
				)
			).toBe(true);
			expect(backendGuid.endsWith(`\n\n${guidHandoff}`)).toBe(true);

			const renamedSessions = [
				{
					id: '11111111-1111-4111-8111-111111111111',
					name: 'API Service',
					toolType: 'claude-code',
					cwd: '/tmp',
				},
				{
					id: '22222222-2222-4222-8222-222222222222',
					name: 'Web App',
					toolType: 'claude-code',
					cwd: '/tmp',
				},
			];
			const renamedHandoff = '@API-Service fix auth.\n\n@Web-App fix CSS.';
			const renamedScoped = scopeMessageForParticipant(
				renamedHandoff,
				'Backend',
				participants,
				renamedSessions
			);
			expect(
				renamedScoped.startsWith('Focus on the request addressed to Backend (@API-Service) below')
			).toBe(true);
			expect(renamedScoped.endsWith(`\n\n${renamedHandoff}`)).toBe(true);
		});

		it('recognizes underscore-italic and bare backtick-wrapped @mentions', () => {
			const handoff = '_@Backend_ update the SQL query.\n\n`@Frontend` update the table view.';
			const backendScoped = scopeMessageForParticipant(handoff, 'Backend', participants);
			const frontendScoped = scopeMessageForParticipant(handoff, 'Frontend', participants);
			expect(backendScoped.startsWith('Focus on the request addressed to @Backend below')).toBe(
				true
			);
			expect(frontendScoped.startsWith('Focus on the request addressed to @Frontend below')).toBe(
				true
			);
		});

		it('handles same-line backtick mentions and wrapped mentions followed by ordinary inline code', () => {
			const sameLine = '`@Backend` update SQL. `@Frontend` update UI.';
			expect(
				scopeMessageForParticipant(sameLine, 'Backend', participants).startsWith(
					'Focus on the request addressed to @Backend below'
				)
			).toBe(true);
			expect(
				scopeMessageForParticipant(sameLine, 'Frontend', participants).startsWith(
					'Focus on the request addressed to @Frontend below'
				)
			).toBe(true);

			const withCode = '`@Backend` check `auth.ts` and `@Frontend` check `login.tsx`.';
			expect(
				scopeMessageForParticipant(withCode, 'Backend', participants).startsWith(
					'Focus on the request addressed to @Backend below'
				)
			).toBe(true);
			expect(
				scopeMessageForParticipant(withCode, 'Frontend', participants).startsWith(
					'Focus on the request addressed to @Frontend below'
				)
			).toBe(true);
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
