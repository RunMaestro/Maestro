/**
 * @file agent-run-capture.test.ts
 * @description Unit tests for CLI agent-run capture.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { captureCliRun, type CaptureCliRunInput } from '../../../cli/services/agent-run-capture';
import { upsertAgentRun } from '../../../cli/services/agent-run-store';
import type { AgentRun } from '../../../shared/agent-run';

vi.mock('../../../cli/services/agent-run-store', () => ({
	upsertAgentRun: vi.fn(),
	appendAgentRunEvent: vi.fn(),
}));

vi.mock('../../../main/utils/logger', () => ({
	logger: {
		error: vi.fn(),
		warn: vi.fn(),
		info: vi.fn(),
		debug: vi.fn(),
	},
}));

describe('captureCliRun', () => {
	const sampleInput: CaptureCliRunInput = {
		sessionId: 'session-123',
		toolType: 'claude-code',
		cwd: '/workspace/project',
		prompt: 'Implement feature',
		source: 'cli:send',
	};

	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('stores the prompt redacted and capped, as a desktop run does, never verbatim', async () => {
		// An Auto Run document or a synopsis prompt runs to megabytes, and a prompt
		// can carry a pasted credential; the ledger is rewritten whole on every write.
		const secret = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
		await captureCliRun(
			{ ...sampleInput, prompt: `token ${secret} ${'x'.repeat(100_000)}` },
			async () => 0,
			(exitCode) => exitCode
		);

		const stored = vi.mocked(upsertAgentRun).mock.calls as Array<[AgentRun]>;
		expect(stored).toHaveLength(2);
		for (const [run] of stored) {
			expect(run.prompt).not.toContain(secret);
			expect(run.prompt!.length).toBeLessThan(4100);
		}
	});
});
