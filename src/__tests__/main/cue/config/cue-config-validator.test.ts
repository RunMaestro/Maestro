/**
 * Unit tests for `validateSubscription` - focused on the `time.once` event
 * type and the `notify` action added in Phase 01.
 *
 * Mirrors the table-driven style used elsewhere in the cue test suite:
 * a small `base` subscription literal per `describe`, then per-`it` overrides
 * that flip a single field and assert which error message(s) surface.
 */

import { describe, it, expect } from 'vitest';

import {
	validateSettings,
	validateSubscription,
} from '../../../../main/cue/config/cue-config-validator';
import {
	CUE_CHAIN_DEPTH_BOUNDS,
	CUE_CHAIN_RUNS_BOUNDS,
	CUE_CIRCUIT_BREAKER_COOLDOWN_BOUNDS,
	CUE_GLOBAL_CONCURRENCY_BOUNDS,
	CUE_MAX_CONCURRENT_BOUNDS,
	CUE_PAYLOAD_AND_DEBOUNCE_BOUNDS,
	CUE_POLL_INTERVAL_BOUNDS,
	CUE_QUEUE_SIZE_BOUNDS,
	CUE_TIMEOUT_MINUTES_BOUNDS,
	getCuePolicyRule,
} from '../../../../shared/cue/policy-registry';

function errs(sub: unknown): string[] {
	return validateSubscription(sub, 'sub');
}

describe('validateSubscription - bounded plugin delivery', () => {
	const base = {
		name: 'mail',
		event: 'plugin.event',
		prompt: 'Process the event',
		plugin: { pluginId: 'example.plugin', topic: 'mail', config: {} },
	};
	it('reports unsupported plugin fan-out before loading the source', () => {
		expect(errs({ ...base, fan_out: ['other-agent'] })).toContain(
			'sub: "fan_out" is not supported for plugin.event subscriptions'
		);
	});
	it.each([undefined, []])('accepts a single plugin delivery with fan_out=%s', (fanOut) => {
		expect(errs({ ...base, fan_out: fanOut })).toEqual([]);
	});
	it('preserves ordinary event fan-out', () => {
		expect(
			errs({ name: 'startup', event: 'app.startup', prompt: 'Work', fan_out: ['other-agent'] })
		).toEqual([]);
	});
});

describe('validateSubscription - autorun.completed', () => {
	const base = { name: 'review', event: 'autorun.completed', prompt: 'Review the run' };
	const required =
		'sub: "source_session" (the name or id of the agent whose Auto Run to wait for) is required for autorun.completed events';

	it('requires the agent whose Auto Run it waits for', () => {
		expect(errs(base)).toEqual([required]);
	});

	it.each([
		['a name', { source_session: 'Worker' }],
		['several names', { source_session: ['Worker', 'Other'] }],
		['an id alone', { source_session_ids: 'worker-uuid' }],
		['a name with its id', { source_session: 'Worker', source_session_ids: ['worker-uuid'] }],
	])('accepts %s', (_label, source) => {
		expect(errs({ ...base, ...source })).toEqual([]);
	});

	it.each([
		['source_session', ''],
		['source_session', []],
		['source_session', ['Worker', ' ']],
		['source_session', 7],
		['source_session_ids', ''],
		['source_session_ids', [3]],
	])('rejects a malformed %s (%j)', (field, value) => {
		expect(errs({ ...base, source_session: 'Worker', [field]: value })).toEqual([
			`sub: "${field}" must be a non-empty string or non-empty array of non-empty strings for autorun.completed events`,
		]);
	});

	it('does not ask for the chain fields agent.completed needs', () => {
		expect(
			errs({
				...base,
				source_session: 'Worker',
				action: 'command',
				command: { mode: 'shell', shell: 'true' },
			})
		).toEqual([]);
	});
});

describe('validateSubscription - structured CLI send tab placement', () => {
	const base = {
		name: 'triage',
		event: 'app.startup',
		action: 'command',
	};

	it.each([true, false, undefined])('accepts new_tab: %s', (newTab) => {
		expect(
			errs({
				...base,
				command: {
					mode: 'cli',
					cli: {
						command: 'send',
						target: 'agent-xyz',
						message: '/triage',
						...(newTab !== undefined ? { new_tab: newTab } : {}),
					},
				},
			})
		).toEqual([]);
	});

	it.each(['true', 1, null, [], {}])('rejects nonboolean new_tab: %s', (newTab) => {
		expect(
			errs({
				...base,
				command: {
					mode: 'cli',
					cli: { command: 'send', target: 'agent-xyz', new_tab: newTab },
				},
			})
		).toContain('sub: "command.cli.new_tab" must be a boolean when provided');
	});

	it('accepts an existing tab with new_tab absent or false', () => {
		for (const extra of [{}, { new_tab: false }]) {
			expect(
				errs({
					...base,
					command: {
						mode: 'cli',
						cli: { command: 'send', target: 'agent-xyz', tab: 'tab-1', ...extra },
					},
				})
			).toEqual([]);
		}
	});

	it('refuses tab together with new_tab: true', () => {
		expect(
			errs({
				...base,
				command: {
					mode: 'cli',
					cli: { command: 'send', target: 'agent-xyz', tab: 'tab-1', new_tab: true },
				},
			})
		).toContain(
			'sub: "command.cli.tab" and "command.cli.new_tab" cannot both be set - pick an existing tab or a new one'
		);
	});
});

// ────────────────────────────────────────────────────────────────────────────
// time.once event validation
// ────────────────────────────────────────────────────────────────────────────

describe('validateSubscription - time.once', () => {
	const base = {
		name: 'task-1',
		event: 'time.once',
		action: 'notify' as const,
		notify: { message: 'reminder' },
		agent_id: 'agent-xyz',
		fire_at: '2026-05-22T14:30:00-05:00',
	};

	it('accepts a fully valid time.once notify subscription', () => {
		expect(errs(base)).toEqual([]);
	});

	it('accepts fire_at with Z (UTC) suffix', () => {
		expect(errs({ ...base, fire_at: '2026-05-22T14:30:00Z' })).toEqual([]);
	});

	it('accepts fire_at with +HHMM offset (no colon)', () => {
		expect(errs({ ...base, fire_at: '2026-05-22T14:30:00+0500' })).toEqual([]);
	});

	it('rejects missing fire_at', () => {
		const { fire_at, ...rest } = base;
		const found = errs(rest);
		expect(
			found.some((e) =>
				/fire_at is required for time\.once events and must be an ISO-8601 timestamp with timezone/.test(
					e
				)
			)
		).toBe(true);
	});

	it('rejects empty-string fire_at', () => {
		const found = errs({ ...base, fire_at: '' });
		expect(
			found.some((e) =>
				/fire_at is required for time\.once events and must be an ISO-8601 timestamp with timezone/.test(
					e
				)
			)
		).toBe(true);
	});

	it('rejects unparseable fire_at', () => {
		const found = errs({ ...base, fire_at: 'not-a-date' });
		expect(
			found.some((e) =>
				/fire_at is required for time\.once events and must be an ISO-8601 timestamp with timezone/.test(
					e
				)
			)
		).toBe(true);
	});

	it('rejects a non-canonical fire_at (space instead of T) that Date.parse may accept', () => {
		const found = errs({ ...base, fire_at: '2026-05-22 14:30:00-05:00' });
		expect(
			found.some((e) =>
				/fire_at is required for time\.once events and must be an ISO-8601 timestamp with timezone/.test(
					e
				)
			)
		).toBe(true);
	});

	it('rejects fire_at without a timezone offset (naive local time)', () => {
		const found = errs({ ...base, fire_at: '2026-05-22T14:30:00' });
		expect(
			found.some((e) => /fire_at must include a timezone offset \(Z, ±HH:MM, or ±HHMM\)/.test(e))
		).toBe(true);
	});

	it('rejects non-integer grace_minutes', () => {
		const found = errs({ ...base, grace_minutes: 10.5 });
		expect(
			found.some((e) =>
				/"grace_minutes" must be a non-negative integer no greater than 10080/.test(e)
			)
		).toBe(true);
	});

	it('rejects negative grace_minutes', () => {
		const found = errs({ ...base, grace_minutes: -1 });
		expect(
			found.some((e) =>
				/"grace_minutes" must be a non-negative integer no greater than 10080/.test(e)
			)
		).toBe(true);
	});

	it('rejects grace_minutes above the 7-day cap', () => {
		const found = errs({ ...base, grace_minutes: 10081 });
		expect(
			found.some((e) =>
				/"grace_minutes" must be a non-negative integer no greater than 10080/.test(e)
			)
		).toBe(true);
	});

	it('accepts grace_minutes of 0 (disable missed-fire rescue)', () => {
		expect(errs({ ...base, grace_minutes: 0 })).toEqual([]);
	});

	it('accepts grace_minutes at the 7-day cap', () => {
		expect(errs({ ...base, grace_minutes: 10080 })).toEqual([]);
	});

	it('rejects non-boolean self_destruct_on_failure', () => {
		const found = errs({ ...base, self_destruct_on_failure: 'yes' });
		expect(
			found.some((e) =>
				/"self_destruct_on_failure" must be a boolean when provided for time\.once events/.test(e)
			)
		).toBe(true);
	});

	it('accepts self_destruct_on_failure: false', () => {
		expect(errs({ ...base, self_destruct_on_failure: false })).toEqual([]);
	});

	it('rejects missing agent_id', () => {
		const { agent_id, ...rest } = base;
		const found = errs(rest);
		expect(
			found.some((e) =>
				/"agent_id" is required and must be a non-empty string for time\.once events/.test(e)
			)
		).toBe(true);
	});

	it('rejects whitespace-only agent_id', () => {
		const found = errs({ ...base, agent_id: '   ' });
		expect(
			found.some((e) =>
				/"agent_id" is required and must be a non-empty string for time\.once events/.test(e)
			)
		).toBe(true);
	});
});

// ────────────────────────────────────────────────────────────────────────────
// action: 'notify' validation
// ────────────────────────────────────────────────────────────────────────────

describe('validateSubscription - action: notify', () => {
	const base = {
		name: 'notify-1',
		event: 'time.once',
		action: 'notify' as const,
		notify: { message: 'hi' },
		agent_id: 'agent-xyz',
		fire_at: '2026-05-22T14:30:00-05:00',
	};

	it('accepts action: notify even without a prompt field', () => {
		// `prompt` is intentionally absent - notify never reads it.
		expect(errs(base)).toEqual([]);
	});

	it('rejects action: notify without a notify object', () => {
		const { notify, ...rest } = base;
		const found = errs(rest);
		expect(
			found.some((e) =>
				/"notify" is required and must be an object when action is "notify"/.test(e)
			)
		).toBe(true);
	});

	it('rejects notify object with non-string message', () => {
		const found = errs({ ...base, notify: { message: 42 } });
		expect(found.some((e) => /"notify\.message" must be a string when provided/.test(e))).toBe(
			true
		);
	});

	it('rejects notify object with non-boolean sticky', () => {
		const found = errs({ ...base, notify: { message: 'hi', sticky: 'true' } });
		expect(found.some((e) => /"notify\.sticky" must be a boolean when provided/.test(e))).toBe(
			true
		);
	});

	it('accepts notify with empty {} (message falls back at runtime)', () => {
		expect(errs({ ...base, notify: {} })).toEqual([]);
	});

	it('accepts notify with sticky: true', () => {
		expect(errs({ ...base, notify: { message: 'hi', sticky: true } })).toEqual([]);
	});

	it('rejects command field when action is notify', () => {
		const found = errs({
			...base,
			command: { mode: 'shell', shell: 'echo hi' },
		});
		expect(found.some((e) => /"command" is not supported when action is "notify"/.test(e))).toBe(
			true
		);
	});

	it('rejects fan_out when action is notify', () => {
		const found = errs({ ...base, fan_out: ['Agent A', 'Agent B'] });
		expect(found.some((e) => /"fan_out" is not supported when action is "notify"/.test(e))).toBe(
			true
		);
	});

	it('rejects missing agent_id for notify (overrides default looseness)', () => {
		const { agent_id, ...rest } = base;
		const found = errs(rest);
		expect(
			found.some((e) =>
				/"agent_id" is required and must be a non-empty string when action is "notify"/.test(e)
			)
		).toBe(true);
	});

	it('rejects unknown action values', () => {
		const found = errs({ ...base, action: 'explode' });
		expect(
			found.some((e) =>
				/"action" must be "prompt", "command", "notify", or "autorun" when provided/.test(e)
			)
		).toBe(true);
	});
});

describe('validateSubscription - action: autorun', () => {
	const base = {
		name: 'autorun-1',
		event: 'time.once',
		action: 'autorun' as const,
		agent_id: 'agent-xyz',
		fire_at: '2026-05-22T14:30:00-05:00',
		auto_run: { documents: ['/proj/Auto Run Docs/ship.md'] },
	};

	it('accepts action: autorun without a prompt field', () => {
		// An autorun subscription's work is its document list; `prompt` is
		// deliberately absent.
		expect(errs(base)).toEqual([]);
	});

	it('requires auto_run', () => {
		const { auto_run: _omitted, ...withoutAutoRun } = base;
		expect(
			errs(withoutAutoRun).some((e) =>
				/"auto_run" is required and must be an object when action is "autorun"/.test(e)
			)
		).toBe(true);
	});

	it('rejects an empty document list', () => {
		expect(
			errs({ ...base, auto_run: { documents: [] } }).some((e) =>
				/"auto_run\.documents" is required and must be a non-empty array/.test(e)
			)
		).toBe(true);
	});

	it('rejects a reset_on_completion array that does not align with documents', () => {
		// Misaligned flags would reset the wrong document.
		expect(
			errs({
				...base,
				auto_run: { documents: ['/a.md', '/b.md'], reset_on_completion: [true] },
			}).some((e) => /must have one entry per "auto_run\.documents" entry/.test(e))
		).toBe(true);
	});

	it('requires agent_id', () => {
		const { agent_id: _omitted, ...withoutAgent } = base;
		expect(
			errs(withoutAgent).some((e) =>
				/"agent_id" is required and must be a non-empty string when action is "autorun"/.test(e)
			)
		).toBe(true);
	});

	it('rejects fan_out - one Auto Run belongs to one agent', () => {
		expect(
			errs({ ...base, fan_out: ['other-agent'] }).some((e) =>
				/"fan_out" is not supported when action is "autorun"/.test(e)
			)
		).toBe(true);
	});

	it('rejects a non-positive max_loops', () => {
		expect(
			errs({ ...base, auto_run: { documents: ['/a.md'], max_loops: 0 } }).some((e) =>
				/"auto_run\.max_loops" must be a positive integer when provided/.test(e)
			)
		).toBe(true);
	});

	it('accepts both task selection modes and the model-hint opt-out', () => {
		for (const mode of ['task', 'document']) {
			expect(
				errs({
					...base,
					auto_run: { documents: ['/a.md'], task_selection_mode: mode, ignore_model_hints: true },
				})
			).toEqual([]);
		}
	});

	// A typo must not fall back to the default: a per-document schedule would
	// then run one task at a time with nobody watching.
	it('rejects an unknown task_selection_mode', () => {
		expect(
			errs({ ...base, auto_run: { documents: ['/a.md'], task_selection_mode: 'file' } }).some((e) =>
				/"auto_run\.task_selection_mode" must be "task" or "document"/.test(e)
			)
		).toBe(true);
	});

	it('accepts the auto-resume settings and a worktree in every mode', () => {
		const worktrees = [
			{ mode: 'create-new', branch: 'nightly', base_branch: 'rc', create_pr: true },
			{ mode: 'existing-open', agent_id: 'agent-9' },
			{ mode: 'existing-closed', path: '/wt/nightly' },
		];
		for (const worktree of worktrees) {
			expect(
				errs({
					...base,
					auto_run: {
						documents: ['/a.md'],
						auto_resume_on_error: false,
						auto_resume_after_min: 10,
						max_auto_resumes: 3,
						worktree,
					},
				})
			).toEqual([]);
		}
	});

	// A worktree block that cannot be resolved must be an error, never "no
	// worktree": the run would otherwise land in the agent's own checkout.
	it('rejects a worktree block that cannot be resolved', () => {
		expect(
			errs({ ...base, auto_run: { documents: ['/a.md'], worktree: { mode: 'create-new' } } }).some(
				(e) => /"auto_run\.worktree" "branch" is required/.test(e)
			)
		).toBe(true);
		expect(
			errs({ ...base, auto_run: { documents: ['/a.md'], worktree: 'nightly' } }).some((e) =>
				/"auto_run\.worktree" must be an object/.test(e)
			)
		).toBe(true);
	});

	it('rejects wrongly typed auto-resume settings', () => {
		const bad = errs({
			...base,
			auto_run: {
				documents: ['/a.md'],
				auto_resume_on_error: 'no',
				auto_resume_after_min: '10',
				max_auto_resumes: null,
			},
		});
		expect(bad.some((e) => /"auto_run\.auto_resume_on_error" must be a boolean/.test(e))).toBe(
			true
		);
		expect(bad.some((e) => /"auto_run\.auto_resume_after_min" must be a number/.test(e))).toBe(
			true
		);
		expect(bad.some((e) => /"auto_run\.max_auto_resumes" must be a number/.test(e))).toBe(true);
	});

	it('accepts a run_on target and rejects a malformed one', () => {
		expect(
			errs({
				...base,
				auto_run: {
					documents: ['/a.md'],
					run_on: { type: 'source', endpointId: 'ep-ollama', model: 'qwen3:latest' },
				},
			}).some((e) => /run_on/.test(e))
		).toBe(false);
		expect(
			errs({ ...base, auto_run: { documents: ['/a.md'], run_on: { type: 'source' } } }).some((e) =>
				/"auto_run\.run_on":/.test(e)
			)
		).toBe(true);
	});

	it('rejects a non-boolean ignore_model_hints', () => {
		expect(
			errs({ ...base, auto_run: { documents: ['/a.md'], ignore_model_hints: 'yes' } }).some((e) =>
				/"auto_run\.ignore_model_hints" must be a boolean when provided/.test(e)
			)
		).toBe(true);
	});
});

// ────────────────────────────────────────────────────────────────────────────
// github.label event validation
// ────────────────────────────────────────────────────────────────────────────

describe('validateSubscription - github.label', () => {
	const base = {
		name: 'labeled-prs',
		event: 'github.label',
		prompt: 'A label landed',
		agent_id: 'agent-xyz',
	};

	it('accepts a bare github.label subscription (any label, both kinds)', () => {
		expect(errs(base)).toEqual([]);
	});

	it('accepts gh_label_target and a gh_labels array', () => {
		expect(errs({ ...base, gh_label_target: 'pr', gh_labels: ['ready-to-merge'] })).toEqual([]);
	});

	it('accepts a bare string for gh_labels', () => {
		expect(errs({ ...base, gh_labels: 'ready-to-merge' })).toEqual([]);
	});

	it('rejects an unknown gh_label_target', () => {
		const found = errs({ ...base, gh_label_target: 'discussion' });
		expect(found.some((e) => /"gh_label_target" must be one of: pr, issue, both/.test(e))).toBe(
			true
		);
	});

	it('rejects gh_labels entries that are not strings', () => {
		const found = errs({ ...base, gh_labels: ['ok', 7] });
		expect(found.some((e) => /"gh_labels" must be a string or an array of strings/.test(e))).toBe(
			true
		);
	});

	it('rejects poll_minutes below 1', () => {
		const found = errs({ ...base, poll_minutes: 0 });
		expect(found.some((e) => /"poll_minutes" must be a number between 1 and 1440/.test(e))).toBe(
			true
		);
	});

	it('rejects poll_minutes above the poll-interval policy ceiling', () => {
		const max = CUE_POLL_INTERVAL_BOUNDS.maxAllowed;
		expect(errs({ ...base, poll_minutes: max })).toEqual([]);
		expect(errs({ ...base, poll_minutes: max + 1 }).some((e) => /"poll_minutes"/.test(e))).toBe(
			true
		);
	});

	it('rejects gh_state "merged" combined with an issue-only target', () => {
		const found = errs({ ...base, gh_state: 'merged', gh_label_target: 'issue' });
		expect(
			found.some((e) =>
				/"gh_state" value "merged" cannot be combined with "gh_label_target: issue"/.test(e)
			)
		).toBe(true);
	});
});

describe('validateSubscription - gate', () => {
	const base = {
		name: 'triage',
		event: 'github.issue',
		prompt: 'Triage it',
		repo: 'RunMaestro/Maestro',
	};

	it('accepts a gate, with or without a policy', () => {
		expect(errs({ ...base, gate: 'the comment reports a bug' })).toEqual([]);
		expect(errs({ ...base, gate: 'x', gate_on_unavailable: 'run' })).toEqual([]);
		expect(errs({ ...base, gate: 'x', gate_on_unavailable: 'skip' })).toEqual([]);
	});

	it('accepts a gate on any event type', () => {
		expect(
			errs({ name: 'beat', event: 'time.heartbeat', prompt: 'p', interval_minutes: 5, gate: 'x' })
		).toEqual([]);
	});

	it('rejects a gate that is not a non-empty string', () => {
		expect(errs({ ...base, gate: '' }).join('\n')).toMatch(/"gate" must be a non-empty string/);
		expect(errs({ ...base, gate: '   ' }).join('\n')).toMatch(/"gate" must be a non-empty string/);
		expect(errs({ ...base, gate: true }).join('\n')).toMatch(/"gate" must be a non-empty string/);
	});

	it('rejects a gate longer than a condition needs to be', () => {
		expect(errs({ ...base, gate: 'x'.repeat(1001) }).join('\n')).toMatch(
			/"gate" must be at most 1000 characters/
		);
		expect(errs({ ...base, gate: 'x'.repeat(1000) })).toEqual([]);
	});

	it('rejects an unknown gate_on_unavailable, naming the choices', () => {
		const messages = errs({ ...base, gate: 'x', gate_on_unavailable: 'explode' }).join('\n');
		expect(messages).toMatch(/"gate_on_unavailable" must be one of: run, skip/);
		expect(errs({ ...base, gate: 'x', gate_on_unavailable: true }).join('\n')).toMatch(
			/"gate_on_unavailable" must be one of/
		);
	});
});

describe('validateSubscription - on_battery', () => {
	const beat = { name: 'beat', event: 'time.heartbeat', prompt: 'x', interval_minutes: 30 };

	it('accepts run and hold, and names the choices for anything else', () => {
		expect(errs({ ...beat, on_battery: 'run' })).toEqual([]);
		expect(errs({ ...beat, on_battery: 'hold' })).toEqual([]);
		expect(errs({ ...beat, on_battery: 'auto' }).join('\n')).toMatch(
			/"on_battery" must be one of: run, hold/
		);
	});

	it('refuses it on an event that never waits, where it would do nothing', () => {
		for (const event of ['time.once', 'power.battery']) {
			expect(errs({ name: 'x', event, prompt: 'x', on_battery: 'hold' }).join('\n')).toContain(
				`"on_battery" is not supported on "${event}"`
			);
		}
	});

	it('accepts the power events with no fields of their own', () => {
		expect(errs({ name: 'unplugged', event: 'power.battery', prompt: 'x' })).toEqual([]);
		expect(errs({ name: 'plugged', event: 'power.ac', prompt: 'x' })).toEqual([]);
	});
});

describe('validateSubscription - injection screen', () => {
	const base = {
		name: 'triage',
		event: 'github.issue',
		prompt: 'Triage it',
		repo: 'RunMaestro/Maestro',
	};

	it('accepts the screen on or off, with or without a threshold', () => {
		expect(errs({ ...base, screen_injection: true })).toEqual([]);
		expect(errs({ ...base, screen_injection: false })).toEqual([]);
		expect(errs({ ...base, injection_threshold: 0.5 })).toEqual([]);
		expect(errs({ ...base, screen_injection: true, injection_threshold: 1 })).toEqual([]);
	});

	it('rejects a screen_injection that is not a boolean', () => {
		expect(errs({ ...base, screen_injection: 'yes' }).join('\n')).toMatch(
			/"screen_injection" must be true or false/
		);
	});

	it('rejects a threshold that is not above 0 and at most 1', () => {
		for (const bad of [0, -1, 1.5, '0.8']) {
			expect(errs({ ...base, injection_threshold: bad }).join('\n')).toMatch(
				/"injection_threshold" must be a number above 0 and at most 1/
			);
		}
	});
});

// ────────────────────────────────────────────────────────────────────────────
// GitHub triggers with an optional webhook block
// ────────────────────────────────────────────────────────────────────────────

describe('validateSubscription - GitHub triggers with a webhook', () => {
	const base = {
		name: 'review-prs',
		event: 'github.pull_request',
		prompt: 'Review it',
		agent_id: 'agent-xyz',
		repo: 'org/repo',
	};

	it('accepts a GitHub trigger with no webhook block', () => {
		expect(errs(base)).toEqual([]);
	});

	it('accepts a webhook block with a secret env var', () => {
		expect(errs({ ...base, webhook: { secret_env: 'GH_WEBHOOK_SECRET' } })).toEqual([]);
		expect(
			errs({ ...base, event: 'github.label', webhook: { secret_env: 'GH_WEBHOOK_SECRET' } })
		).toEqual([]);
	});

	it('rejects a webhook block with no secret, naming the event', () => {
		const found = errs({ ...base, event: 'github.issue', webhook: { path: 'issues' } });
		expect(
			found.some((e) =>
				/"webhook.secret" or "webhook.secret_env" is required for github.issue/.test(e)
			)
		).toBe(true);
	});

	it('rejects both a literal secret and a secret env var', () => {
		const found = errs({ ...base, webhook: { secret: 'x', secret_env: 'Y' } });
		expect(found.some((e) => /mutually exclusive/.test(e))).toBe(true);
	});

	it('rejects a webhook that is not an object', () => {
		const found = errs({ ...base, event: 'github.label', webhook: 'yes' });
		expect(found.some((e) => /"webhook" must be an object for github.label/.test(e))).toBe(true);
	});

	it('rejects inline webhook.secret shorter than 16 characters and accepts >= 16', () => {
		const shortErrs = errs({ ...base, webhook: { secret: '123456789012345' } });
		expect(shortErrs.some((e) => /at least 16 characters/.test(e))).toBe(true);

		const okErrs = errs({ ...base, webhook: { secret: '1234567890123456' } });
		expect(okErrs).toEqual([]);
	});
});

// ────────────────────────────────────────────────────────────────────────────
// presence.* event validation
// ────────────────────────────────────────────────────────────────────────────

describe('validateSubscription - system.wake / agent.idle', () => {
	it.each([
		['system.wake', 'min_sleep_minutes'],
		['agent.idle', 'idle_minutes'],
	])('%s takes an optional %s of at least 1', (event, field) => {
		const base = { name: 'sub', event, prompt: 'Go' };
		expect(errs(base)).toEqual([]);
		expect(errs({ ...base, [field]: 5 })).toEqual([]);
		for (const bad of [0, -1, '5', Number.NaN]) {
			expect(errs({ ...base, [field]: bad }).join()).toContain(`"${field}" must be a number >= 1`);
		}
	});
});

describe('validateSubscription - presence.return / presence.leave', () => {
	const base = { name: 'welcome-back', event: 'presence.return', prompt: 'Catch me up' };

	it('accepts a bare presence subscription (default away time)', () => {
		expect(errs(base)).toEqual([]);
		expect(errs({ ...base, event: 'presence.leave' })).toEqual([]);
	});

	it('accepts away_minutes and settle_minutes on a return', () => {
		expect(errs({ ...base, away_minutes: 30, settle_minutes: 5 })).toEqual([]);
		expect(errs({ ...base, settle_minutes: 0 })).toEqual([]);
	});

	it('rejects an away_minutes below one minute', () => {
		const found = errs({ ...base, away_minutes: 0.5 });
		expect(found.some((e) => /"away_minutes" must be a number >= 1/.test(e))).toBe(true);
	});

	it('rejects a negative settle_minutes', () => {
		const found = errs({ ...base, settle_minutes: -1 });
		expect(found.some((e) => /"settle_minutes" must be a number >= 0/.test(e))).toBe(true);
	});

	it('rejects settle_minutes on a leave', () => {
		const found = errs({ ...base, event: 'presence.leave', settle_minutes: 5 });
		expect(found.some((e) => /"settle_minutes" only applies to presence.return/.test(e))).toBe(
			true
		);
	});
});

// tier / model / effort
// ────────────────────────────────────────────────────────────────────────────

describe('validateSubscription - tier / model / effort', () => {
	const base = {
		name: 'review',
		event: 'time.heartbeat',
		interval_minutes: 30,
		prompt: 'Review the latest changes',
	};

	it('accepts a tier with an effort', () => {
		expect(errs({ ...base, tier: 'high', effort: 'low' })).toEqual([]);
	});

	it('accepts an exact model with an effort', () => {
		expect(errs({ ...base, model: 'gpt-5.5-codex', effort: 'medium' })).toEqual([]);
	});

	it('rejects a misspelled tier rather than silently running the default model', () => {
		const found = errs({ ...base, tier: 'hgih' });
		expect(found.some((e) => /"tier" must be one of: low, medium, high/.test(e))).toBe(true);
	});

	it('rejects a misspelled effort', () => {
		const found = errs({ ...base, effort: 'max' });
		expect(found.some((e) => /"effort" must be one of: low, medium, high/.test(e))).toBe(true);
	});

	it('rejects an empty model', () => {
		const found = errs({ ...base, model: '   ' });
		expect(found.some((e) => /"model" must be a non-empty string/.test(e))).toBe(true);
	});

	it('rejects tier and model together', () => {
		const found = errs({ ...base, tier: 'high', model: 'opus' });
		expect(found.some((e) => /set "tier" or "model", not both/.test(e))).toBe(true);
	});

	it('rejects model settings on a notify subscription', () => {
		const found = errs({
			...base,
			action: 'notify',
			notify: { message: 'hi' },
			agent_id: 'agent-xyz',
			tier: 'low',
		});
		expect(found.some((e) => /not supported when action is "notify"/.test(e))).toBe(true);
	});

	it('rejects model settings on a command subscription', () => {
		const found = errs({
			...base,
			action: 'command',
			command: { mode: 'shell', shell: 'echo hi' },
			effort: 'high',
		});
		expect(found.some((e) => /not supported when action is "command"/.test(e))).toBe(true);
	});
});

/**
 * The validator and the policy rules read one set of numbers (the policy
 * registry). A value at a bound passes; one step past it fails, so a cue.yaml
 * the validator accepts is never one the policy refuses outright.
 */
describe('validator limits agree with the policy registry', () => {
	it("uses the policy rules' own bounds objects", () => {
		expect(getCuePolicyRule('cue.guard.timeout-minutes')?.bounds).toEqual(
			CUE_TIMEOUT_MINUTES_BOUNDS
		);
		expect(getCuePolicyRule('cue.guard.queue-size')?.bounds).toEqual(CUE_QUEUE_SIZE_BOUNDS);
		expect(getCuePolicyRule('cue.guard.max-concurrent')?.bounds).toEqual(CUE_MAX_CONCURRENT_BOUNDS);
		expect(getCuePolicyRule('cue.guard.chain-depth')?.bounds).toEqual(CUE_CHAIN_DEPTH_BOUNDS);
	});

	it.each([
		['timeout_minutes', CUE_TIMEOUT_MINUTES_BOUNDS],
		['queue_size', CUE_QUEUE_SIZE_BOUNDS],
		['max_concurrent', CUE_MAX_CONCURRENT_BOUNDS],
		['max_global_concurrent', CUE_GLOBAL_CONCURRENCY_BOUNDS],
		['max_chain_depth', CUE_CHAIN_DEPTH_BOUNDS],
		['max_chain_runs', CUE_CHAIN_RUNS_BOUNDS],
		['circuit_breaker_cooldown_minutes', CUE_CIRCUIT_BREAKER_COOLDOWN_BOUNDS],
	] as const)('settings.%s accepts its bounds and rejects one past the ceiling', (key, bounds) => {
		// max_chain_depth above 10 also needs max_chain_runs; supply it so only the bound decides.
		const extra = key === 'max_chain_depth' ? { max_chain_runs: 25 } : {};
		expect(validateSettings({ [key]: bounds.minAllowed, ...extra })).toEqual([]);
		expect(validateSettings({ [key]: bounds.maxAllowed, ...extra })).toEqual([]);
		const errors = validateSettings({ [key]: bounds.maxAllowed + 1, ...extra });
		expect(errors).toHaveLength(1);
		expect(errors[0]).toContain(`${bounds.minAllowed} and ${bounds.maxAllowed}`);
	});

	it('keeps an older file above the timeout and queue ceilings loadable, with a warning', () => {
		const warnings: string[] = [];
		const errors = validateSettings(
			{
				timeout_minutes: CUE_TIMEOUT_MINUTES_BOUNDS.maxAllowed + 1,
				queue_size: CUE_QUEUE_SIZE_BOUNDS.maxAllowed + 1,
			},
			{ legacyLoadWarnings: warnings }
		);
		expect(errors).toEqual([]);
		expect(warnings).toHaveLength(2);
		expect(warnings[0]).toContain('timeout_minutes');
		expect(warnings[1]).toContain('queue_size');
	});

	describe('subscription payload and timing limits', () => {
		const base = { name: 'w', event: 'file.changed', watch: 'src/**', prompt: 'p' };
		const bounds = CUE_PAYLOAD_AND_DEBOUNCE_BOUNDS;

		it.each([
			['max_output_chars', bounds.source_output_max_chars],
			['source_output_max_chars', bounds.source_output_max_chars],
			['webhook_body_max_chars', bounds.webhook_body_max_chars],
			['cli_send_timeout_ms', bounds.cli_send_timeout_ms],
			['debounce_ms', bounds.file_debounce_ms],
			['file_debounce_ms', bounds.file_debounce_ms],
			['fan_in_timeout_minutes', bounds.fan_in_timeout_minutes],
		] as const)('%s accepts its bounds and rejects values outside them', (key, b) => {
			expect(errs({ ...base, [key]: b.minAllowed })).toEqual([]);
			expect(errs({ ...base, [key]: b.maxAllowed })).toEqual([]);
			expect(errs({ ...base, [key]: b.minAllowed - 1 }).some((e) => e.includes(key))).toBe(true);
			expect(errs({ ...base, [key]: b.maxAllowed + 1 }).some((e) => e.includes(key))).toBe(true);
		});
	});
});
