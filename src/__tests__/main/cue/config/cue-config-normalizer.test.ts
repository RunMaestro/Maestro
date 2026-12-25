/**
 * Passthrough tests for the Cue config normalizer's `time.once` + `notify`
 * fields. These fields were added in Phase 01; this file guards against
 * silent drops in `normalizeSubscription` / `normalizeNotify` that the
 * validator wouldn't catch (loadCueConfig skips validation but always runs
 * the normalizer).
 *
 * Pattern mirrors `cue-config-normalizer-fanout.test.ts`: real temp project
 * root + yaml.dump → parseCueConfigDocument → materializeCueConfig.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as yaml from 'js-yaml';

vi.mock('../../../../main/utils/sentry', () => ({
	captureException: vi.fn(),
}));

import {
	parseCueConfigDocument,
	materializeCueConfig,
} from '../../../../main/cue/config/cue-config-normalizer';

let projectRoot = '';

beforeEach(() => {
	projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-once-norm-'));
});

afterEach(() => {
	if (projectRoot && fs.existsSync(projectRoot)) {
		fs.rmSync(projectRoot, { recursive: true, force: true });
	}
});

describe('normalizer - structured CLI send tab placement', () => {
	it.each([true, false, undefined])('preserves new_tab: %s through YAML loading', (newTab) => {
		const cli = {
			command: 'send',
			target: 'agent-xyz',
			message: '/triage',
			...(newTab !== undefined ? { new_tab: newTab } : {}),
		};
		const doc = parseCueConfigDocument(
			yaml.dump({
				subscriptions: [
					{
						name: 'triage',
						event: 'app.startup',
						action: 'command',
						command: { mode: 'cli', cli },
					},
				],
			}),
			projectRoot
		);

		const { config } = materializeCueConfig(doc!);
		expect(config.subscriptions[0].command).toEqual({ mode: 'cli', cli });
		if (newTab === undefined) {
			expect(config.subscriptions[0].command).not.toHaveProperty('cli.new_tab');
		}
	});

	it.each(['true', 1, null])('drops malformed new_tab: %s', (newTab) => {
		const doc = parseCueConfigDocument(
			yaml.dump({
				subscriptions: [
					{
						name: 'triage',
						event: 'app.startup',
						action: 'command',
						command: {
							mode: 'cli',
							cli: { command: 'send', target: 'agent-xyz', new_tab: newTab },
						},
					},
				],
			}),
			projectRoot
		);

		const { config } = materializeCueConfig(doc!);
		expect(config.subscriptions[0].command).not.toHaveProperty('cli.new_tab');
	});
});

describe('normalizer - time.once field passthrough', () => {
	it('passes through fire_at as a string', () => {
		const raw = yaml.dump({
			subscriptions: [
				{
					name: 'task-1',
					event: 'time.once',
					action: 'notify',
					notify: { message: 'reminder' },
					agent_id: 'agent-xyz',
					fire_at: '2026-05-22T14:30:00-05:00',
				},
			],
		});

		const doc = parseCueConfigDocument(raw, projectRoot);
		expect(doc).not.toBeNull();
		const { config } = materializeCueConfig(doc!);
		expect(config.subscriptions[0].fire_at).toBe('2026-05-22T14:30:00-05:00');
	});

	it('drops non-string fire_at to undefined', () => {
		const raw = yaml.dump({
			subscriptions: [
				{
					name: 'task-1',
					event: 'time.once',
					action: 'notify',
					notify: { message: 'r' },
					agent_id: 'agent-xyz',
					fire_at: 12345,
				},
			],
		});

		const doc = parseCueConfigDocument(raw, projectRoot);
		const { config } = materializeCueConfig(doc!);
		expect(config.subscriptions[0].fire_at).toBeUndefined();
	});

	it('passes through grace_minutes when it is a non-negative integer', () => {
		const raw = yaml.dump({
			subscriptions: [
				{
					name: 'task-1',
					event: 'time.once',
					action: 'notify',
					notify: { message: 'r' },
					agent_id: 'agent-xyz',
					fire_at: '2026-05-22T14:30:00Z',
					grace_minutes: 45,
				},
			],
		});

		const doc = parseCueConfigDocument(raw, projectRoot);
		const { config } = materializeCueConfig(doc!);
		expect(config.subscriptions[0].grace_minutes).toBe(45);
	});

	it('passes through grace_minutes: 0 (disables missed-fire rescue)', () => {
		const raw = yaml.dump({
			subscriptions: [
				{
					name: 'task-1',
					event: 'time.once',
					action: 'notify',
					notify: { message: 'r' },
					agent_id: 'agent-xyz',
					fire_at: '2026-05-22T14:30:00Z',
					grace_minutes: 0,
				},
			],
		});

		const doc = parseCueConfigDocument(raw, projectRoot);
		const { config } = materializeCueConfig(doc!);
		// `0` must survive - the trigger source treats it as "disable rescue"
		// and the normalizer's defensive coercion must not collapse it to
		// undefined (which would let the runtime default of 360 take over).
		expect(config.subscriptions[0].grace_minutes).toBe(0);
	});

	it('drops non-integer / negative grace_minutes to undefined', () => {
		const cases = [10.5, -1, Number.NaN, 'huge', null];
		for (const value of cases) {
			const raw = yaml.dump({
				subscriptions: [
					{
						name: 'task-1',
						event: 'time.once',
						action: 'notify',
						notify: { message: 'r' },
						agent_id: 'agent-xyz',
						fire_at: '2026-05-22T14:30:00Z',
						grace_minutes: value,
					},
				],
			});
			const doc = parseCueConfigDocument(raw, projectRoot);
			const { config } = materializeCueConfig(doc!);
			expect(config.subscriptions[0].grace_minutes).toBeUndefined();
		}
	});

	it('passes through self_destruct_on_failure: true', () => {
		const raw = yaml.dump({
			subscriptions: [
				{
					name: 'task-1',
					event: 'time.once',
					action: 'notify',
					notify: { message: 'r' },
					agent_id: 'agent-xyz',
					fire_at: '2026-05-22T14:30:00Z',
					self_destruct_on_failure: true,
				},
			],
		});

		const doc = parseCueConfigDocument(raw, projectRoot);
		const { config } = materializeCueConfig(doc!);
		expect(config.subscriptions[0].self_destruct_on_failure).toBe(true);
	});

	it('passes through self_destruct_on_failure: false', () => {
		const raw = yaml.dump({
			subscriptions: [
				{
					name: 'task-1',
					event: 'time.once',
					action: 'notify',
					notify: { message: 'r' },
					agent_id: 'agent-xyz',
					fire_at: '2026-05-22T14:30:00Z',
					self_destruct_on_failure: false,
				},
			],
		});

		const doc = parseCueConfigDocument(raw, projectRoot);
		const { config } = materializeCueConfig(doc!);
		// `false` must survive - the runtime default is `true`, so a dropped
		// `false` would silently re-enable self-destruct on failure.
		expect(config.subscriptions[0].self_destruct_on_failure).toBe(false);
	});

	it('drops non-boolean self_destruct_on_failure to undefined', () => {
		const raw = yaml.dump({
			subscriptions: [
				{
					name: 'task-1',
					event: 'time.once',
					action: 'notify',
					notify: { message: 'r' },
					agent_id: 'agent-xyz',
					fire_at: '2026-05-22T14:30:00Z',
					self_destruct_on_failure: 'yes',
				},
			],
		});

		const doc = parseCueConfigDocument(raw, projectRoot);
		const { config } = materializeCueConfig(doc!);
		expect(config.subscriptions[0].self_destruct_on_failure).toBeUndefined();
	});

	it('passes agent_id through unchanged', () => {
		const raw = yaml.dump({
			subscriptions: [
				{
					name: 'task-1',
					event: 'time.once',
					action: 'notify',
					notify: { message: 'r' },
					agent_id: 'fe7c6b37-d7b1-4c2f-9049-f2288dd10c16',
					fire_at: '2026-05-22T14:30:00Z',
				},
			],
		});

		const doc = parseCueConfigDocument(raw, projectRoot);
		const { config } = materializeCueConfig(doc!);
		expect(config.subscriptions[0].agent_id).toBe('fe7c6b37-d7b1-4c2f-9049-f2288dd10c16');
	});
});

describe('normalizer - action: notify passthrough', () => {
	it('passes through action: notify and a full notify block', () => {
		const raw = yaml.dump({
			subscriptions: [
				{
					name: 'task-1',
					event: 'time.once',
					action: 'notify',
					notify: { message: 'hi there', sticky: true },
					agent_id: 'agent-xyz',
					fire_at: '2026-05-22T14:30:00Z',
				},
			],
		});

		const doc = parseCueConfigDocument(raw, projectRoot);
		const { config } = materializeCueConfig(doc!);
		const sub = config.subscriptions[0];
		expect(sub.action).toBe('notify');
		expect(sub.notify).toEqual({ message: 'hi there', sticky: true });
	});

	it('preserves notify with only a message (no sticky)', () => {
		const raw = yaml.dump({
			subscriptions: [
				{
					name: 'task-1',
					event: 'time.once',
					action: 'notify',
					notify: { message: 'reminder' },
					agent_id: 'agent-xyz',
					fire_at: '2026-05-22T14:30:00Z',
				},
			],
		});

		const doc = parseCueConfigDocument(raw, projectRoot);
		const { config } = materializeCueConfig(doc!);
		expect(config.subscriptions[0].notify).toEqual({ message: 'reminder' });
	});

	it('preserves empty notify object (executor falls back to label/prompt/name)', () => {
		const raw = yaml.dump({
			subscriptions: [
				{
					name: 'task-1',
					event: 'time.once',
					action: 'notify',
					notify: {},
					agent_id: 'agent-xyz',
					fire_at: '2026-05-22T14:30:00Z',
				},
			],
		});

		const doc = parseCueConfigDocument(raw, projectRoot);
		const { config } = materializeCueConfig(doc!);
		expect(config.subscriptions[0].notify).toEqual({});
	});

	it('drops malformed notify (non-object) to undefined', () => {
		const raw = yaml.dump({
			subscriptions: [
				{
					name: 'task-1',
					event: 'time.once',
					action: 'notify',
					notify: 'oops',
					agent_id: 'agent-xyz',
					fire_at: '2026-05-22T14:30:00Z',
				},
			],
		});

		const doc = parseCueConfigDocument(raw, projectRoot);
		const { config } = materializeCueConfig(doc!);
		expect(config.subscriptions[0].notify).toBeUndefined();
	});

	it('drops non-string notify.message and non-boolean notify.sticky silently', () => {
		const raw = yaml.dump({
			subscriptions: [
				{
					name: 'task-1',
					event: 'time.once',
					action: 'notify',
					notify: { message: 42, sticky: 'yes' },
					agent_id: 'agent-xyz',
					fire_at: '2026-05-22T14:30:00Z',
				},
			],
		});

		const doc = parseCueConfigDocument(raw, projectRoot);
		const { config } = materializeCueConfig(doc!);
		// The validator surfaces these as errors when invoked; the normalizer
		// is the lenient pass that strips garbage so loadCueConfig (which
		// skips validation) doesn't propagate non-CueNotifyConfig values into
		// the runtime.
		expect(config.subscriptions[0].notify).toEqual({});
	});

	it('rejects unknown action values (leaves action undefined)', () => {
		const raw = yaml.dump({
			subscriptions: [
				{
					name: 'task-1',
					event: 'time.once',
					action: 'explode',
					notify: { message: 'r' },
					agent_id: 'agent-xyz',
					fire_at: '2026-05-22T14:30:00Z',
				},
			],
		});

		const doc = parseCueConfigDocument(raw, projectRoot);
		const { config } = materializeCueConfig(doc!);
		expect(config.subscriptions[0].action).toBeUndefined();
	});
});

describe('normalizer - github re-trigger field passthrough', () => {
	function normalizeSub(sub: Record<string, unknown>) {
		const raw = yaml.dump({ subscriptions: [sub] });
		const doc = parseCueConfigDocument(raw, projectRoot);
		return materializeCueConfig(doc!).config.subscriptions[0];
	}

	const base = {
		name: 'issue-replies',
		event: 'github.issue',
		prompt: 'Someone replied',
		enabled: true,
		repo: 'RunMaestro/Maestro',
		filter: { is_retrigger: true },
	};

	it('keeps retrigger_on_comments and max_notifications for the poller', () => {
		const sub = normalizeSub({ ...base, retrigger_on_comments: true, max_notifications: 25 });
		expect(sub.retrigger_on_comments).toBe(true);
		expect(sub.max_notifications).toBe(25);
		expect(sub.filter).toEqual({ is_retrigger: true });
	});

	it('keeps max_notifications: 0 (the unlimited sentinel)', () => {
		expect(normalizeSub({ ...base, max_notifications: 0 }).max_notifications).toBe(0);
	});

	it('drops malformed values rather than passing them to the poller', () => {
		const sub = normalizeSub({ ...base, retrigger_on_comments: 'yes', max_notifications: 2.5 });
		expect(sub.retrigger_on_comments).toBeUndefined();
		expect(sub.max_notifications).toBeUndefined();
		expect(normalizeSub({ ...base, max_notifications: -1 }).max_notifications).toBeUndefined();
	});
});

describe('normalizer - gate field passthrough', () => {
	function normalizeSub(sub: Record<string, unknown>) {
		const raw = yaml.dump({ subscriptions: [sub] });
		const doc = parseCueConfigDocument(raw, projectRoot);
		return materializeCueConfig(doc!).config.subscriptions[0];
	}

	const base = {
		name: 'triage',
		event: 'github.issue',
		prompt: 'Triage it',
		enabled: true,
		repo: 'RunMaestro/Maestro',
	};

	it('keeps gate and gate_on_unavailable for the dispatch service', () => {
		const sub = normalizeSub({
			...base,
			gate: '  the comment reports a bug  ',
			gate_on_unavailable: 'skip',
		});
		expect(sub.gate).toBe('the comment reports a bug');
		expect(sub.gate_on_unavailable).toBe('skip');
	});

	it('leaves both undefined when the YAML has no gate', () => {
		const sub = normalizeSub(base);
		expect(sub.gate).toBeUndefined();
		expect(sub.gate_on_unavailable).toBeUndefined();
	});

	it('treats a blank gate as no gate', () => {
		expect(normalizeSub({ ...base, gate: '   ' }).gate).toBeUndefined();
	});

	it('drops malformed values rather than passing them to dispatch', () => {
		const sub = normalizeSub({ ...base, gate: 42, gate_on_unavailable: 'explode' });
		expect(sub.gate).toBeUndefined();
		expect(sub.gate_on_unavailable).toBeUndefined();
	});
});

describe('normalizer - injection screen field passthrough', () => {
	function normalizeSub(sub: Record<string, unknown>) {
		const raw = yaml.dump({ subscriptions: [sub] });
		const doc = parseCueConfigDocument(raw, projectRoot);
		return materializeCueConfig(doc!).config.subscriptions[0];
	}

	const base = {
		name: 'triage',
		event: 'github.issue',
		prompt: 'Triage it',
		enabled: true,
		repo: 'RunMaestro/Maestro',
	};

	it('keeps on_battery, and drops a value nothing reads', () => {
		expect(normalizeSub({ ...base, on_battery: 'hold' }).on_battery).toBe('hold');
		expect(normalizeSub(base).on_battery).toBeUndefined();
		expect(normalizeSub({ ...base, on_battery: 'auto' }).on_battery).toBeUndefined();
	});

	it('keeps screen_injection and injection_threshold for the dispatch service', () => {
		const on = normalizeSub({ ...base, screen_injection: true, injection_threshold: 0.6 });
		expect(on.screen_injection).toBe(true);
		expect(on.injection_threshold).toBe(0.6);
		expect(normalizeSub({ ...base, screen_injection: false }).screen_injection).toBe(false);
	});

	// Absent is "apply the default", which depends on the action. Turning it
	// into `false` here would switch the default screen off for every command.
	it('leaves both undefined when the YAML sets neither', () => {
		const sub = normalizeSub(base);
		expect(sub.screen_injection).toBeUndefined();
		expect(sub.injection_threshold).toBeUndefined();
	});

	it('drops malformed values rather than passing them to dispatch', () => {
		const sub = normalizeSub({ ...base, screen_injection: 'yes', injection_threshold: 5 });
		expect(sub.screen_injection).toBeUndefined();
		expect(sub.injection_threshold).toBeUndefined();
	});
});

describe('normalizer - github.label field passthrough', () => {
	function normalizeSub(sub: Record<string, unknown>) {
		const raw = yaml.dump({ subscriptions: [sub] });
		const doc = parseCueConfigDocument(raw, projectRoot);
		return materializeCueConfig(doc!).config.subscriptions[0];
	}

	const base = {
		name: 'labeled-prs',
		event: 'github.label',
		prompt: 'A label landed',
		enabled: true,
	};

	it('passes through gh_label_target and gh_labels', () => {
		const sub = normalizeSub({
			...base,
			gh_label_target: 'pr',
			gh_labels: ['ready-to-merge', 'needs-rebase'],
		});
		expect(sub.gh_label_target).toBe('pr');
		expect(sub.gh_labels).toEqual(['ready-to-merge', 'needs-rebase']);
	});

	it('accepts a bare string for gh_labels', () => {
		expect(normalizeSub({ ...base, gh_labels: 'ready-to-merge' }).gh_labels).toEqual([
			'ready-to-merge',
		]);
	});

	it('trims, drops blanks, and de-duplicates gh_labels', () => {
		expect(
			normalizeSub({ ...base, gh_labels: [' bug ', 'bug', '', '   ', 'triage'] }).gh_labels
		).toEqual(['bug', 'triage']);
	});

	it('drops gh_labels entirely when nothing usable remains', () => {
		expect(normalizeSub({ ...base, gh_labels: ['', '  '] }).gh_labels).toBeUndefined();
	});

	it('drops an unknown gh_label_target rather than passing it to the poller', () => {
		expect(
			normalizeSub({ ...base, gh_label_target: 'discussion' }).gh_label_target
		).toBeUndefined();
	});
});

describe('normalizer - action: autorun option passthrough', () => {
	function normalizeSub(sub: Record<string, unknown>) {
		const raw = yaml.dump({ subscriptions: [sub] });
		const doc = parseCueConfigDocument(raw, projectRoot);
		return materializeCueConfig(doc!).config.subscriptions[0];
	}

	const base = {
		name: 'nightly',
		event: 'time.once',
		action: 'autorun',
		agent_id: 'agent-xyz',
		fire_at: '2030-01-01T10:00:00.000Z',
		enabled: true,
	};

	it('carries task_selection_mode and ignore_model_hints to the engine', () => {
		const sub = normalizeSub({
			...base,
			auto_run: {
				documents: ['/proj/a.md'],
				task_selection_mode: 'document',
				ignore_model_hints: true,
			},
		});

		expect(sub.auto_run).toMatchObject({
			task_selection_mode: 'document',
			ignore_model_hints: true,
		});
	});

	it('carries a valid run_on target to the engine and drops a malformed one', () => {
		const sub = normalizeSub({
			...base,
			auto_run: {
				documents: ['/proj/a.md'],
				run_on: {
					type: 'source',
					endpointId: 'ep-ollama',
					model: 'qwen3:latest',
					contextTokens: 131072,
				},
			},
		});
		expect(sub.auto_run?.run_on).toEqual({
			type: 'source',
			endpointId: 'ep-ollama',
			model: 'qwen3:latest',
			contextTokens: 131072,
		});

		const bad = normalizeSub({
			...base,
			auto_run: { documents: ['/proj/a.md'], run_on: { type: 'source' } },
		});
		expect(bad.auto_run).not.toHaveProperty('run_on');
	});

	it('leaves both absent when the document does not set them', () => {
		const sub = normalizeSub({ ...base, auto_run: { documents: ['/proj/a.md'] } });

		expect(sub.auto_run).not.toHaveProperty('task_selection_mode');
		expect(sub.auto_run).not.toHaveProperty('ignore_model_hints');
	});

	it('carries the auto-resume settings and the worktree to the engine', () => {
		const sub = normalizeSub({
			...base,
			auto_run: {
				documents: ['/proj/a.md'],
				auto_resume_on_error: false,
				auto_resume_after_min: 10,
				max_auto_resumes: 3,
				worktree: { mode: 'create-new', branch: 'nightly', base_branch: 'rc', create_pr: true },
			},
		});

		expect(sub.auto_run).toMatchObject({
			auto_resume_on_error: false,
			auto_resume_after_min: 10,
			max_auto_resumes: 3,
			worktree: { mode: 'create-new', branch: 'nightly', base_branch: 'rc', create_pr: true },
		});
	});

	// Carrying on without the block would run the documents in the owning
	// agent's own checkout, so the whole payload is unusable instead.
	it('drops the whole payload when its worktree block cannot be resolved', () => {
		const sub = normalizeSub({
			...base,
			auto_run: { documents: ['/proj/a.md'], worktree: { mode: 'create-new' } },
		});

		expect(sub.auto_run).toBeUndefined();
	});

	it('drops an unknown task_selection_mode rather than handing it to the launch', () => {
		const sub = normalizeSub({
			...base,
			auto_run: { documents: ['/proj/a.md'], task_selection_mode: 'file' },
		});

		expect(sub.auto_run).not.toHaveProperty('task_selection_mode');
	});
});

describe('normalizer - presence and tier / model / effort passthrough', () => {
	function normalizeSub(sub: Record<string, unknown>) {
		const raw = yaml.dump({ subscriptions: [sub] });
		const doc = parseCueConfigDocument(raw, projectRoot);
		return materializeCueConfig(doc!).config.subscriptions[0];
	}

	it('passes through away_minutes and settle_minutes', () => {
		const sub = normalizeSub({
			name: 'welcome-back',
			event: 'presence.return',
			prompt: 'Catch me up',
			away_minutes: 30,
			settle_minutes: 5,
		});
		expect(sub.event).toBe('presence.return');
		expect(sub.away_minutes).toBe(30);
		expect(sub.settle_minutes).toBe(5);
	});

	it('leaves both undefined when omitted or not numeric', () => {
		const sub = normalizeSub({
			name: 'stepped-away',
			event: 'presence.leave',
			prompt: 'Post away status',
			away_minutes: 'soon',
		});
		expect(sub.away_minutes).toBeUndefined();
		expect(sub.settle_minutes).toBeUndefined();
	});

	const base = {
		name: 'review',
		event: 'time.heartbeat',
		interval_minutes: 30,
		prompt: 'Review the latest changes',
		enabled: true,
	};

	it('keeps tier and effort so the run uses the model the YAML asks for', () => {
		const sub = normalizeSub({ ...base, tier: 'high', effort: 'low' });
		expect(sub.tier).toBe('high');
		expect(sub.effort).toBe('low');
		expect(sub.model).toBeUndefined();
	});

	it('keeps an exact model, trimmed', () => {
		expect(normalizeSub({ ...base, model: '  gpt-5.5-codex ' }).model).toBe('gpt-5.5-codex');
	});

	it('drops values outside the low | medium | high vocabulary', () => {
		const sub = normalizeSub({ ...base, tier: 'max', effort: 7, model: '' });
		expect(sub.tier).toBeUndefined();
		expect(sub.effort).toBeUndefined();
		expect(sub.model).toBeUndefined();
	});
});

describe('plugin source normalization failures', () => {
	it.each([
		{ pluginId: 'invalid id', topic: 'fixture.received', config: {} },
		{ pluginId: 'com.example.fixture', topic: '', config: {} },
		{
			pluginId: 'com.example.fixture',
			topic: 'fixture.received',
			config: { huge: 'x'.repeat(17 * 1024) },
		},
	])(
		'keeps unrelated subscriptions available for validation when the source is malformed',
		(plugin) => {
			const raw = yaml.dump({
				subscriptions: [
					{ name: 'bad-source', event: 'plugin.event', plugin },
					{ name: 'startup', event: 'app.startup', prompt: 'work' },
				],
			});
			const doc = parseCueConfigDocument(raw, projectRoot);
			expect(doc).not.toBeNull();
			const { config } = materializeCueConfig(doc!);
			expect(config.subscriptions.find((sub) => sub.name === 'startup')).toBeDefined();
			expect(config.subscriptions.find((sub) => sub.name === 'bad-source')?.plugin).toBeUndefined();
		}
	);
});

describe('normalizer - policy and boundary field passthrough', () => {
	it('passes through valid CueSettings and CueSubscription policy fields', () => {
		const raw = yaml.dump({
			settings: {
				preset: 'strict',
				max_global_concurrent: 4,
				max_chain_depth: 6,
				max_chain_runs: 15,
				max_runs_per_hour: 30,
				circuit_breaker_failures: 4,
				circuit_breaker_cooldown_minutes: 10,
				max_cost_usd_per_day: 12.5,
				max_tokens_per_day: 750_000,
				susfactor_fail_mode: 'closed',
				susfactor_max_chars: 18_000,
			},
			subscriptions: [
				{
					name: 'pr-watch',
					event: 'file.changed',
					watch: 'src/**/*.ts',
					prompt: 'Inspect change',
					permission_mode: 'readonly',
					shell_arg_mode: 'env-only',
					source_output_max_chars: 12_000,
					max_output_chars: 16_000,
					webhook_body_max_chars: 20_000,
					cli_send_timeout_ms: 45_000,
					file_debounce_ms: 2_500,
					debounce_ms: 2_500,
					watch_ignore: ['dist/**', 'tmp/**'],
					self_edit_cooldown_ms: 4_000,
					allow_self_retrigger: false,
					max_runs_per_hour: 25,
				},
			],
		});

		const doc = parseCueConfigDocument(raw, projectRoot);
		const { config } = materializeCueConfig(doc!);
		expect(config.settings).toMatchObject({
			preset: 'strict',
			max_global_concurrent: 4,
			max_chain_depth: 6,
			max_chain_runs: 15,
			max_runs_per_hour: 30,
			circuit_breaker_failures: 4,
			circuit_breaker_cooldown_minutes: 10,
			max_cost_usd_per_day: 12.5,
			max_tokens_per_day: 750_000,
			susfactor_fail_mode: 'closed',
			susfactor_max_chars: 18_000,
		});
		expect(config.subscriptions[0]).toMatchObject({
			permission_mode: 'readonly',
			shell_arg_mode: 'env-only',
			source_output_max_chars: 12_000,
			max_output_chars: 16_000,
			webhook_body_max_chars: 20_000,
			cli_send_timeout_ms: 45_000,
			file_debounce_ms: 2_500,
			debounce_ms: 2_500,
			watch_ignore: ['dist/**', 'tmp/**'],
			self_edit_cooldown_ms: 4_000,
			allow_self_retrigger: false,
			max_runs_per_hour: 25,
		});
	});

	it('drops invalid policy field values without breaking legacy subscriptions', () => {
		const raw = yaml.dump({
			settings: {
				preset: 'unsafe',
				max_global_concurrent: 0,
				max_cost_usd_per_day: -5,
				susfactor_fail_mode: 'ignore',
			},
			subscriptions: [
				{
					name: 'basic',
					event: 'app.startup',
					prompt: 'hello',
					permission_mode: 'yolo',
					webhook_body_max_chars: -10,
					watch_ignore: [123],
					allow_self_retrigger: 'yes',
				},
			],
		});

		const doc = parseCueConfigDocument(raw, projectRoot);
		const { config } = materializeCueConfig(doc!);
		expect(config.settings.preset).toBeUndefined();
		expect(config.settings.max_global_concurrent).toBeUndefined();
		expect(config.settings.max_cost_usd_per_day).toBeUndefined();
		expect(config.settings.susfactor_fail_mode).toBeUndefined();
		expect(config.subscriptions[0].permission_mode).toBeUndefined();
		expect(config.subscriptions[0].webhook_body_max_chars).toBeUndefined();
		expect(config.subscriptions[0].watch_ignore).toBeUndefined();
		expect(config.subscriptions[0].allow_self_retrigger).toBeUndefined();
	});
});
