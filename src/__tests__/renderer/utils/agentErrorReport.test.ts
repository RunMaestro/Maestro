import { describe, it, expect } from 'vitest';
import { agentErrorCause, formatAgentErrorReport } from '../../../renderer/utils/agentErrorReport';
import type { AgentError } from '../../../renderer/types';

const LONG_MESSAGE =
	'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://chatgpt.com/backend-api/codex/responses';

function makeError(overrides: Partial<AgentError> = {}): AgentError {
	return {
		type: 'auth_expired',
		message: 'Unauthorized access. Please check your API key.',
		recoverable: true,
		agentId: 'codex',
		timestamp: Date.UTC(2026, 11, 10, 0, 45, 3),
		parsedJson: { type: 'error', message: LONG_MESSAGE },
		...overrides,
	};
}

describe('agentErrorCause', () => {
	const crash = (raw: AgentError['raw']) =>
		makeError({
			type: 'agent_crashed',
			agentId: 'claude-code',
			message: 'Agent exited with code 1',
			raw: { exitCode: 1, ...raw },
		});

	it('names a crash by the last line the agent printed', () => {
		expect(
			agentErrorCause(
				crash({
					stderr: 'starting\n\u001b[31mAPI Error: 500 Internal server error\u001b[0m\n',
					stdout: '{"type":"system","subtype":"init"}\n',
				})
			)
		).toBe('Claude Code stopped: API Error: 500 Internal server error');
	});

	it('takes a line that starts with a level in brackets for text, not for JSON', () => {
		const stderr = '[{"type":"event","da\n[ERROR] Failed to start\n';
		expect(agentErrorCause(crash({ stderr }))).toBe('Claude Code stopped: [ERROR] Failed to start');
	});

	it('says so when the agent printed no reason', () => {
		expect(agentErrorCause(crash({ stdout: '{"type":"system"}' }))).toBe(
			'Claude Code stopped with exit code 1 and did not say why.'
		);
	});
});

describe('formatAgentErrorReport', () => {
	it('includes title, context, time, message and classification', () => {
		const error = makeError();
		const report = formatAgentErrorReport(error, { agentName: 'Codex', sessionName: 'Archer' });

		expect(report.startsWith('Authentication Required\nCodex • Archer\n')).toBe(true);
		expect(report).toContain(new Date(error.timestamp).toLocaleString());
		expect(report).toContain('Unauthorized access. Please check your API key.');
		expect(report).toContain('Type: auth_expired');
		expect(report).toContain('Agent: codex');
		expect(report).toContain('Recoverable: yes');
	});

	it('copies the JSON payload untruncated', () => {
		const report = formatAgentErrorReport(makeError());
		expect(report).toContain('Error details (JSON):');
		expect(report).toContain(LONG_MESSAGE);
	});

	it('includes raw process output and ids when present', () => {
		const report = formatAgentErrorReport(
			makeError({
				sessionId: 'sess-1',
				sshRemoteId: 'remote-1',
				raw: { exitCode: 1, stderr: 'boom on stderr', stdout: 'out text', errorLine: 'the line' },
			})
		);
		expect(report).toContain('Session: sess-1');
		expect(report).toContain('SSH remote: remote-1');
		expect(report).toContain('Exit code: 1');
		expect(report).toContain('Error line:\nthe line');
		expect(report).toContain('stderr:\nboom on stderr');
		expect(report).toContain('stdout:\nout text');
	});

	it('omits empty sections and context', () => {
		const report = formatAgentErrorReport(makeError({ parsedJson: undefined, recoverable: false }));
		expect(report).not.toContain('Error details (JSON)');
		expect(report).not.toContain('stderr:');
		expect(report).not.toContain('•');
		expect(report).toContain('Recoverable: no');
	});

	it('falls back to String() for payloads JSON cannot serialize', () => {
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		const report = formatAgentErrorReport(makeError({ parsedJson: circular }));
		expect(report).toContain('Error details (JSON):\n[object Object]');
	});
});
