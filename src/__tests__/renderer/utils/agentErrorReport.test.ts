import { describe, it, expect } from 'vitest';
import { formatAgentErrorReport } from '../../../renderer/utils/agentErrorReport';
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
