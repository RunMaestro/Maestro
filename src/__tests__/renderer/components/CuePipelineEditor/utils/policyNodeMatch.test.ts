import { describe, it, expect } from 'vitest';
import {
	matchPolicyNodesByKey,
	matchPolicyViolationNodes,
	resolvePolicySafeFix,
} from '../../../../../renderer/components/CuePipelineEditor/utils/policyNodeMatch';
import type { CuePolicyViolation } from '../../../../../shared/cue/policy-contracts';
import type { CuePipeline, PipelineNode } from '../../../../../shared/cue-pipeline-types';

function makeTriggerNode(
	id: string,
	subscriptionName?: string,
	config: Record<string, unknown> = {}
): PipelineNode {
	return {
		id,
		type: 'trigger',
		position: { x: 0, y: 0 },
		data: {
			eventType: 'time.heartbeat',
			label: 'Heartbeat',
			subscriptionName,
			config,
		},
	};
}

function makeAgentNode(
	id: string,
	nodeKey: string | undefined,
	permissionMode: 'readonly' | 'standard' | 'full' = 'standard'
): PipelineNode {
	return {
		id,
		type: 'agent',
		position: { x: 100, y: 0 },
		data: {
			sessionId: `s-${id}`,
			sessionName: `Agent ${id}`,
			toolType: 'claude-code',
			nodeKey,
			permissionMode,
		},
	};
}

function makeCommandNode(
	id: string,
	name: string,
	shell: string,
	owningSessionId = 's1',
	nodeKey?: string
): PipelineNode {
	return {
		id,
		type: 'command',
		position: { x: 200, y: 0 },
		data: {
			name,
			mode: 'shell',
			shell,
			owningSessionId,
			owningSessionName: 'Repo Agent',
			nodeKey,
		},
	};
}

function makePipeline(id: string, name: string, nodes: PipelineNode[]): CuePipeline {
	return { id, name, color: '#06b6d4', nodes, edges: [] };
}

function makeViolation(overrides: Partial<CuePolicyViolation> = {}): CuePolicyViolation {
	return {
		policyId: 'cue.guard.heartbeat-interval',
		tier: 1,
		outcome: 'warn',
		code: 'CUE_GUARDRAIL_VIOLATION',
		message: 'Heartbeat interval too frequent.',
		overridable: true,
		allowedScopes: ['once'],
		maxDurationMs: null,
		requireConfirmPhrase: false,
		requireReason: false,
		enterpriseLocked: false,
		blastRadius: {
			summary: 'Frequent runs.',
			affectedAgents: [],
			affectedSubscriptions: [],
		},
		remediation: {
			summary: 'Increase interval_minutes.',
		},
		...overrides,
	};
}

describe('policyNodeMatch & resolvePolicySafeFix', () => {
	it('matches trigger by nodeKey equal to subscriptionName in a multi-trigger, multi-pipeline setup', () => {
		const p1 = makePipeline('p1', 'Pipeline A', [
			makeTriggerNode('trig-1', 'Pipeline A', { interval_minutes: 10 }),
			makeTriggerNode('trig-2', 'Pipeline A-chain-2', { interval_minutes: 0.1 }),
		]);
		const p2 = makePipeline('p2', 'Pipeline B', [
			makeTriggerNode('trig-1', 'Pipeline B', { interval_minutes: 15 }),
		]);

		const violation = makeViolation({
			nodeKey: 'Pipeline A-chain-2',
			safeFix: { label: 'Set interval_minutes to 5', patch: { interval_minutes: 5 } },
			blastRadius: {
				summary: 'Too frequent.',
				affectedAgents: [],
				affectedSubscriptions: ['Pipeline A-chain-2'],
			},
		});

		const matches = matchPolicyViolationNodes(violation, [p1, p2]);
		expect(matches).toHaveLength(1);
		expect(matches[0].pipeline.id).toBe('p1');
		expect(matches[0].node.id).toBe('trig-2');

		const byKey = matchPolicyNodesByKey('Pipeline A-chain-2', [p1, p2]);
		expect(byKey).toHaveLength(1);
		expect(byKey[0].node.id).toBe('trig-2');

		const resolved = resolvePolicySafeFix(violation, [p1, p2]);
		expect(resolved).toEqual({
			pipelineId: 'p1',
			nodeId: 'trig-2',
			update: { config: { interval_minutes: 5 } },
		});
	});

	it('falls back to blastRadius.affectedSubscriptions when nodeKey is absent and exactly one node matches', () => {
		const p1 = makePipeline('p1', 'Pipeline A', [
			makeTriggerNode('trig-1', 'sub-poll', { poll_minutes: 1 }),
			makeTriggerNode('trig-2', 'sub-other', { poll_minutes: 10 }),
		]);

		const violation = makeViolation({
			policyId: 'cue.guard.github-poll-interval',
			nodeKey: undefined,
			safeFix: { label: 'Set poll_minutes to 5', patch: { poll_minutes: 5 } },
			blastRadius: {
				summary: 'Polls too often.',
				affectedAgents: [],
				affectedSubscriptions: ['sub-poll'],
			},
		});

		expect(resolvePolicySafeFix(violation, [p1])).toEqual({
			pipelineId: 'p1',
			nodeId: 'trig-1',
			update: { config: { poll_minutes: 5 } },
		});
	});

	it('returns null when affectedSubscriptions fallback matches zero or multiple nodes', () => {
		const p1 = makePipeline('p1', 'Pipeline A', [
			makeTriggerNode('trig-1', 'dup-sub', { max_notifications: 0 }),
		]);
		const p2 = makePipeline('p2', 'Pipeline B', [
			makeTriggerNode('trig-2', 'dup-sub', { max_notifications: 0 }),
		]);

		const ambiguous = makeViolation({
			nodeKey: undefined,
			safeFix: { label: 'Set max_notifications to 10', patch: { max_notifications: 10 } },
			blastRadius: {
				summary: 'Unlimited retrigger.',
				affectedAgents: [],
				affectedSubscriptions: ['dup-sub'],
			},
		});
		expect(resolvePolicySafeFix(ambiguous, [p1, p2])).toBeNull();

		const missing = makeViolation({
			nodeKey: undefined,
			safeFix: { label: 'Set max_notifications to 10', patch: { max_notifications: 10 } },
			blastRadius: {
				summary: 'Unlimited retrigger.',
				affectedAgents: [],
				affectedSubscriptions: ['no-such-sub'],
			},
		});
		expect(resolvePolicySafeFix(missing, [p1, p2])).toBeNull();
	});

	it('matches agent permission_mode fix by nodeKey and never falls back to permissionMode === full', () => {
		const p1 = makePipeline('p1', 'Pipeline A', [
			makeAgentNode('agent-1', 'key-1', 'full'),
			makeAgentNode('agent-2', 'key-2', 'full'),
		]);

		const targeted = makeViolation({
			policyId: 'cue.critical.unattended-full-access',
			tier: 3,
			nodeKey: 'key-2',
			safeFix: {
				label: "Switch permission_mode to 'standard'",
				patch: { permission_mode: 'standard' },
			},
		});
		expect(resolvePolicySafeFix(targeted, [p1])).toEqual({
			pipelineId: 'p1',
			nodeId: 'agent-2',
			update: { permissionMode: 'standard' },
		});

		const untargeted = makeViolation({
			policyId: 'cue.critical.unattended-full-access',
			tier: 3,
			nodeKey: undefined,
			safeFix: {
				label: "Switch permission_mode to 'standard'",
				patch: { permission_mode: 'standard' },
			},
		});
		expect(matchPolicyViolationNodes(untargeted, [p1])).toEqual([]);
		expect(resolvePolicySafeFix(untargeted, [p1])).toBeNull();
	});

	it('translates shell_arg_mode env-only on POSIX and returns null on Windows-local or no-op rewrites', () => {
		const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
		const p1 = makePipeline('p1', 'Pipeline A', [
			makeCommandNode(
				'cmd-1',
				'lint-pr',
				'npm run lint -- {{CUE_FILE_PATH}}',
				's-local',
				'cmd-key'
			),
			makeCommandNode(
				'cmd-2',
				'clean-pr',
				'npm run lint -- "$CUE_FILE_PATH"',
				's-local',
				'cmd-clean'
			),
		]);

		const envOnlyViolation = makeViolation({
			policyId: 'cue.floor.shell-arg-safety',
			tier: 0,
			nodeKey: 'cmd-key',
			safeFix: { label: 'Switch to env-only ($CUE_*)', patch: { shell_arg_mode: 'env-only' } },
		});
		const cleanViolation = makeViolation({
			policyId: 'cue.floor.shell-arg-safety',
			tier: 0,
			nodeKey: 'cmd-clean',
			safeFix: { label: 'Switch to env-only ($CUE_*)', patch: { shell_arg_mode: 'env-only' } },
		});

		try {
			Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
			expect(resolvePolicySafeFix(envOnlyViolation, [p1])).toEqual({
				pipelineId: 'p1',
				nodeId: 'cmd-1',
				update: { shell: 'npm run lint -- "$CUE_FILE_PATH"' },
			});
			expect(resolvePolicySafeFix(cleanViolation, [p1])).toBeNull();

			Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
			expect(
				resolvePolicySafeFix(envOnlyViolation, [p1], {
					sessions: [{ id: 's-local' }],
				})
			).toBeNull();

			// Remote SSH session on Windows targets a POSIX shell
			expect(
				resolvePolicySafeFix(envOnlyViolation, [p1], {
					sessions: [{ id: 's-local', sshRemoteId: 'ssh-1' }],
				})
			).toEqual({
				pipelineId: 'p1',
				nodeId: 'cmd-1',
				update: { shell: 'npm run lint -- "$CUE_FILE_PATH"' },
			});
		} finally {
			if (originalPlatformDescriptor) {
				Object.defineProperty(process, 'platform', originalPlatformDescriptor);
			}
		}
	});

	it('returns null for settings patches and unmodeled subscription keys', () => {
		const p1 = makePipeline('p1', 'Pipeline A', [
			makeTriggerNode('trig-1', 'sub-1', { watch: '**/*' }),
		]);

		const unrepresentablePatches: Record<string, unknown>[] = [
			{ settings: { max_concurrent: 2 } },
			{ name: 'sanitized' },
			{ watch: 'src/**/*' },
			{ max_runs_per_hour: 10 },
			{ allow_self_retrigger: false, self_edit_cooldown_ms: 3000 },
			{ auto_run: { worktree: { create_pr: false } } },
		];

		for (const patch of unrepresentablePatches) {
			const violation = makeViolation({
				nodeKey: 'sub-1',
				safeFix: { label: 'Apply fix', patch },
				blastRadius: {
					summary: 'Policy violation.',
					affectedAgents: [],
					affectedSubscriptions: ['sub-1'],
				},
			});
			expect(resolvePolicySafeFix(violation, [p1])).toBeNull();
		}
	});
});
