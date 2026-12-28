import { describe, it, expect, vi } from 'vitest';
import {
	createCueDispatchService,
	type CueDispatchServiceDeps,
} from '../../../main/cue/cue-dispatch-service';
import { createCueEvent } from '../../../main/cue/cue-types';
import type { CueSubscription } from '../../../shared/cue';
import { configurePluginCueHost } from '../../../main/cue/triggers/cue-plugin-trigger-source';

function makeDeps(
	sessionsByName: Array<{ id: string; name: string }> = [
		{ id: 's-1', name: 'alpha' },
		{ id: 's-2', name: 'bravo' },
	]
): {
	deps: CueDispatchServiceDeps;
	executeRun: ReturnType<typeof vi.fn>;
	logs: Array<[string, string]>;
} {
	const logs: Array<[string, string]> = [];
	const executeRun = vi.fn();
	const deps: CueDispatchServiceDeps = {
		getSessions: () => sessionsByName,
		executeRun: executeRun as CueDispatchServiceDeps['executeRun'],
		onLog: (level, message) => {
			logs.push([level, message]);
		},
	};
	return { deps, executeRun, logs };
}

function makeSub(overrides: Partial<CueSubscription> = {}): CueSubscription {
	return {
		name: 'my-sub',
		event: 'time.heartbeat',
		enabled: true,
		prompt: 'default prompt',
		...overrides,
	};
}

describe('createCueDispatchService', () => {
	describe('single-target', () => {
		it('returns 1 and dispatches when sub has a prompt', () => {
			const { deps, executeRun } = makeDeps();
			const svc = createCueDispatchService(deps);
			const sub = makeSub({ prompt: 'hello' });
			const event = createCueEvent('time.heartbeat', 'my-sub');

			const dispatched = svc.dispatchSubscription('owner', sub, event, 'src');

			expect(dispatched).toBe(1);
			expect(executeRun).toHaveBeenCalledTimes(1);
		});

		it('returns 0 and warns when prompt is empty', () => {
			const { deps, executeRun, logs } = makeDeps();
			const svc = createCueDispatchService(deps);
			const sub = makeSub({ prompt: '' });
			const event = createCueEvent('time.heartbeat', 'my-sub');

			const dispatched = svc.dispatchSubscription('owner', sub, event, 'src');

			expect(dispatched).toBe(0);
			expect(executeRun).not.toHaveBeenCalled();
			expect(logs.some(([level, msg]) => level === 'warn' && /no prompt/.test(msg))).toBe(true);
		});

		it('uses promptOverride when provided', () => {
			const { deps, executeRun } = makeDeps();
			const svc = createCueDispatchService(deps);
			const sub = makeSub({ prompt: '' });
			const event = createCueEvent('time.heartbeat', 'my-sub');

			const dispatched = svc.dispatchSubscription('owner', sub, event, 'src', 0, 'override!');

			expect(dispatched).toBe(1);
			expect(executeRun).toHaveBeenCalledWith(
				'owner',
				'override!',
				expect.anything(),
				'my-sub',
				undefined, // pipelineName
				undefined,
				0,
				undefined,
				undefined,
				undefined,
				undefined, // chainRootId
				undefined, // parentEventId
				undefined, // notify
				undefined, // autoRun
				undefined // turnSettings
			);
		});
	});

	describe('action: autorun', () => {
		it('threads the captured auto_run payload to executeRun', () => {
			const { deps, executeRun } = makeDeps();
			const svc = createCueDispatchService(deps);
			const autoRun = { documents: ['/proj/a.md'] };
			const sub = makeSub({ prompt: '', action: 'autorun', auto_run: autoRun });
			const event = createCueEvent('time.once', 'my-sub');

			expect(svc.dispatchSubscription('owner', sub, event, 'src')).toBe(1);
			// autoRun rides in the trailing positional slot, after notify.
			const call = executeRun.mock.calls[0];
			expect(call[13]).toEqual(autoRun);
			// The prompt slot is back-filled so the "no prompt -> skip" gate
			// cannot silently drop a scheduled run.
			expect(call[1]).toBe('/proj/a.md');
		});

		it('refuses to dispatch an autorun subscription with no documents', () => {
			const { deps, executeRun, logs } = makeDeps();
			const svc = createCueDispatchService(deps);
			const sub = makeSub({ prompt: '', action: 'autorun', auto_run: { documents: [] } });
			const event = createCueEvent('time.once', 'my-sub');

			expect(svc.dispatchSubscription('owner', sub, event, 'src')).toBe(0);
			expect(executeRun).not.toHaveBeenCalled();
			// A scheduled run fires unattended, so a silent no-op is
			// indistinguishable from never having fired at all.
			expect(logs.some(([level, msg]) => level === 'error' && /no documents/.test(msg))).toBe(true);
		});
	});

	describe('fan-out', () => {
		it('refuses unsupported durable fan-out before starting any target, even with permissive source authorization', () => {
			const { deps, executeRun } = makeDeps();
			executeRun.mockReturnValueOnce(true).mockReturnValueOnce(false);
			configurePluginCueHost({ register: () => () => {}, authorize: () => true });
			try {
				const svc = createCueDispatchService(deps);
				const sub = makeSub({ event: 'plugin.event', fan_out: ['alpha', 'bravo'] });
				const event = createCueEvent('plugin.event', 'my-sub');
				expect(svc.dispatchSubscription('owner', sub, event, 'src')).toBe(0);
				expect(executeRun).not.toHaveBeenCalled();
			} finally {
				configurePluginCueHost(undefined);
			}
		});
		it('returns 2 when both targets have prompts', () => {
			const { deps, executeRun } = makeDeps();
			const svc = createCueDispatchService(deps);
			const sub = makeSub({
				fan_out: ['alpha', 'bravo'],
				fan_out_prompts: ['for alpha', 'for bravo'],
				prompt: 'fallback',
			});
			const event = createCueEvent('time.heartbeat', 'my-sub');

			const dispatched = svc.dispatchSubscription('owner', sub, event, 'src');

			expect(dispatched).toBe(2);
			expect(executeRun).toHaveBeenCalledTimes(2);
			expect(executeRun.mock.calls[0][1]).toBe('for alpha');
			expect(executeRun.mock.calls[1][1]).toBe('for bravo');
		});

		it('returns 1 and warns when only one fan-out target has a prompt', () => {
			const { deps, executeRun, logs } = makeDeps();
			const svc = createCueDispatchService(deps);
			const sub = makeSub({
				fan_out: ['alpha', 'bravo'],
				fan_out_prompts: ['for alpha', ''],
				prompt: '',
			});
			const event = createCueEvent('time.heartbeat', 'my-sub');

			const dispatched = svc.dispatchSubscription('owner', sub, event, 'src');

			expect(dispatched).toBe(1);
			expect(executeRun).toHaveBeenCalledTimes(1);
			expect(logs.some(([level, msg]) => level === 'warn' && /has no prompt/.test(msg))).toBe(true);
		});

		it('returns 0 and emits an error log when every fan-out target is skipped', () => {
			// This is the "manual trigger with 2 agents does nothing" scenario
			// the user reported: both agents had empty prompts due to the earlier
			// debounce race, so fan-out skipped both without any user-visible feedback.
			// Now the dispatcher emits an error log naming every skipped target.
			const { deps, executeRun, logs } = makeDeps();
			const svc = createCueDispatchService(deps);
			const sub = makeSub({
				fan_out: ['alpha', 'bravo'],
				fan_out_prompts: ['', ''],
				prompt: '',
			});
			const event = createCueEvent('time.heartbeat', 'my-sub');

			const dispatched = svc.dispatchSubscription('owner', sub, event, 'src');

			expect(dispatched).toBe(0);
			expect(executeRun).not.toHaveBeenCalled();
			const errorLog = logs.find(([level]) => level === 'error');
			expect(errorLog).toBeDefined();
			expect(errorLog![1]).toMatch(/no fan-out targets ran/);
			expect(errorLog![1]).toMatch(/alpha \(empty prompt\)/);
			expect(errorLog![1]).toMatch(/bravo \(empty prompt\)/);
		});

		it('tracks not-found targets alongside empty-prompt targets', () => {
			const { deps, logs } = makeDeps([{ id: 's-1', name: 'alpha' }]);
			const svc = createCueDispatchService(deps);
			const sub = makeSub({
				fan_out: ['alpha', 'ghost'],
				fan_out_prompts: ['', ''],
				prompt: '',
			});
			const event = createCueEvent('time.heartbeat', 'my-sub');

			const dispatched = svc.dispatchSubscription('owner', sub, event, 'src');

			expect(dispatched).toBe(0);
			const errorLog = logs.find(([level]) => level === 'error');
			expect(errorLog![1]).toMatch(/alpha \(empty prompt\)/);
			expect(errorLog![1]).toMatch(/ghost \(not found\)/);
		});

		// `fan_out` carries the display name at save time; renaming an agent
		// would otherwise silently drop it from dispatch (the YAML name no
		// longer matches any live session). `fan_out_ids` is the stable-id
		// mirror - the dispatcher must prefer it over the stale name.
		it('resolves fan-out target by fan_out_ids when the agent has been renamed', () => {
			const { deps, executeRun } = makeDeps([
				// Renamed: id is still 's-1', name is now 'alpha-renamed'.
				{ id: 's-1', name: 'alpha-renamed' },
			]);
			const svc = createCueDispatchService(deps);
			const sub = makeSub({
				fan_out: ['alpha'], // stale display name from YAML
				fan_out_ids: ['s-1'], // stable id
				prompt: 'hello',
			});
			const event = createCueEvent('time.heartbeat', 'my-sub');

			const dispatched = svc.dispatchSubscription('owner', sub, event, 'src');

			expect(dispatched).toBe(1);
			expect(executeRun).toHaveBeenCalledWith(
				's-1',
				'hello',
				expect.anything(),
				'my-sub',
				undefined, // pipelineName
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined, // chainRootId
				undefined, // parentEventId
				undefined, // notify
				undefined, // autoRun
				undefined, // turnSettings
				{ sourceSessionId: 'owner' } // dispatchPolicy
			);
		});

		it('falls back to name match when fan_out_ids is absent (legacy YAML)', () => {
			const { deps, executeRun } = makeDeps([{ id: 's-1', name: 'alpha' }]);
			const svc = createCueDispatchService(deps);
			const sub = makeSub({
				fan_out: ['alpha'],
				prompt: 'hello',
			});
			const event = createCueEvent('time.heartbeat', 'my-sub');

			const dispatched = svc.dispatchSubscription('owner', sub, event, 'src');

			expect(dispatched).toBe(1);
			expect(executeRun).toHaveBeenCalledWith(
				's-1',
				'hello',
				expect.anything(),
				'my-sub',
				undefined, // pipelineName
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined, // chainRootId
				undefined, // parentEventId
				undefined, // notify
				undefined, // autoRun
				undefined, // turnSettings
				{ sourceSessionId: 'owner' } // dispatchPolicy
			);
		});
	});

	describe('action: notify', () => {
		it('resolves the toast body from notify.message and threads sticky through', () => {
			const { deps, executeRun } = makeDeps();
			const svc = createCueDispatchService(deps);
			const sub = makeSub({
				action: 'notify',
				agent_id: 's-1',
				prompt: '',
				notify: { message: 'Standup in 5', sticky: true },
			});
			const event = createCueEvent('time.once', 'my-sub');

			const dispatched = svc.dispatchSubscription('s-1', sub, event, 'src');

			expect(dispatched).toBe(1);
			const args = executeRun.mock.calls[0];
			// prompt slot carries the resolved message
			expect(args[1]).toBe('Standup in 5');
			// notify config arrives at position 13 with the resolved message and sticky
			expect(args[12]).toEqual({ message: 'Standup in 5', sticky: true });
		});

		it('falls back to label when notify.message is missing', () => {
			const { deps, executeRun } = makeDeps();
			const svc = createCueDispatchService(deps);
			const sub = makeSub({
				action: 'notify',
				agent_id: 's-1',
				prompt: '',
				label: 'Coffee time',
				notify: {},
			});
			const event = createCueEvent('time.once', 'my-sub');

			svc.dispatchSubscription('s-1', sub, event, 'src');

			const args = executeRun.mock.calls[0];
			expect(args[1]).toBe('Coffee time');
			expect(args[12]).toEqual({ message: 'Coffee time' });
		});

		it('falls back to prompt then name when neither notify.message nor label is set', () => {
			const { deps, executeRun } = makeDeps();
			const svc = createCueDispatchService(deps);
			const sub = makeSub({
				action: 'notify',
				agent_id: 's-1',
				prompt: 'inline prompt body',
				notify: {},
			});
			const event = createCueEvent('time.once', 'my-sub');

			svc.dispatchSubscription('s-1', sub, event, 'src');
			expect(executeRun.mock.calls[0][1]).toBe('inline prompt body');

			executeRun.mockClear();
			const subNoPrompt = makeSub({
				name: 'standup',
				action: 'notify',
				agent_id: 's-1',
				prompt: '',
				notify: {},
			});
			svc.dispatchSubscription('s-1', subNoPrompt, event, 'src');
			expect(executeRun.mock.calls[0][1]).toBe('standup');
		});

		it('dispatches notify subs even when prompt is empty (no "no prompt" skip)', () => {
			const { deps, executeRun, logs } = makeDeps();
			const svc = createCueDispatchService(deps);
			const sub = makeSub({
				action: 'notify',
				agent_id: 's-1',
				prompt: '',
				notify: { message: 'Hello' },
			});
			const event = createCueEvent('time.once', 'my-sub');

			const dispatched = svc.dispatchSubscription('s-1', sub, event, 'src');

			expect(dispatched).toBe(1);
			expect(executeRun).toHaveBeenCalledTimes(1);
			expect(logs.some(([level, msg]) => level === 'warn' && /no prompt/.test(msg))).toBe(false);
		});
	});

	describe('turn settings (tier / model / effort)', () => {
		it("threads a single-target sub's model choice as the last executeRun arg", () => {
			const { deps, executeRun } = makeDeps();
			const svc = createCueDispatchService(deps);
			const sub = makeSub({ prompt: 'hello', tier: 'high', effort: 'low' });

			svc.dispatchSubscription('owner', sub, createCueEvent('time.heartbeat', 'my-sub'), 'src');

			expect(executeRun.mock.calls[0][14]).toEqual({ tier: 'high', effort: 'low' });
		});

		it('gives every fan-out target the same model choice', () => {
			const { deps, executeRun } = makeDeps();
			const svc = createCueDispatchService(deps);
			const sub = makeSub({ fan_out: ['alpha', 'bravo'], prompt: 'p', model: 'gpt-5.5-codex' });

			svc.dispatchSubscription('owner', sub, createCueEvent('time.heartbeat', 'my-sub'), 'src');

			expect(executeRun).toHaveBeenCalledTimes(2);
			expect(executeRun.mock.calls[0][14]).toEqual({ model: 'gpt-5.5-codex' });
			expect(executeRun.mock.calls[1][14]).toEqual({ model: 'gpt-5.5-codex' });
		});

		it('passes undefined when the sub sets no model choice', () => {
			const { deps, executeRun } = makeDeps();
			const svc = createCueDispatchService(deps);

			svc.dispatchSubscription(
				'owner',
				makeSub({ prompt: 'hello' }),
				createCueEvent('time.heartbeat', 'my-sub'),
				'src'
			);

			expect(executeRun.mock.calls[0][14]).toBeUndefined();
		});
	});

	describe('onTriggerFired (cue.fired plugin hook)', () => {
		it('fires once per dispatch with the source event TYPE only (no prompt text)', () => {
			const { deps } = makeDeps();
			const onTriggerFired = vi.fn();
			const svc = createCueDispatchService({ ...deps, onTriggerFired });
			const sub = makeSub({ prompt: 'secret prompt body that must never leak' });
			const event = createCueEvent('time.heartbeat', 'my-sub');

			svc.dispatchSubscription('owner', sub, event, 'src');

			expect(onTriggerFired).toHaveBeenCalledTimes(1);
			expect(onTriggerFired).toHaveBeenCalledWith('time.heartbeat');
			// Exactly one string arg - no object/extra args that could carry a prompt.
			const call = onTriggerFired.mock.calls[0];
			expect(call).toHaveLength(1);
			expect(typeof call[0]).toBe('string');
		});

		it('fires once for a fan-out dispatch (per subscription, not per target)', () => {
			const { deps } = makeDeps();
			const onTriggerFired = vi.fn();
			const svc = createCueDispatchService({ ...deps, onTriggerFired });
			const sub = makeSub({ fan_out: ['alpha', 'bravo'], prompt: 'p' });
			const event = createCueEvent('time.heartbeat', 'my-sub');

			svc.dispatchSubscription('owner', sub, event, 'src');

			expect(onTriggerFired).toHaveBeenCalledTimes(1);
			expect(onTriggerFired).toHaveBeenCalledWith('time.heartbeat');
		});
	});

	describe('dispatchPolicy.sourceOutputMaxChars precedence', () => {
		it('prefers max_output_chars over source_output_max_chars to match resolveSourceOutputMaxChars', () => {
			const { deps, executeRun } = makeDeps();
			const svc = createCueDispatchService(deps);
			const sub = makeSub({
				prompt: 'main',
				output_prompt: 'summarize',
				max_output_chars: 40,
				source_output_max_chars: 400,
			});

			svc.dispatchSubscription('owner', sub, createCueEvent('file.changed', 'my-sub'), 'src');

			expect(executeRun).toHaveBeenCalledTimes(1);
			expect(executeRun.mock.calls[0][15]).toEqual({
				sourceSessionId: 'owner',
				sourceOutputMaxChars: 40,
			});
		});

		it('captures source_output_max_chars when max_output_chars is unset', () => {
			const { deps, executeRun } = makeDeps();
			const svc = createCueDispatchService(deps);
			const sub = makeSub({
				prompt: 'main',
				source_output_max_chars: 250,
			});

			svc.dispatchSubscription('owner', sub, createCueEvent('file.changed', 'my-sub'), 'src');

			expect(executeRun).toHaveBeenCalledTimes(1);
			expect(executeRun.mock.calls[0][15]).toEqual({
				sourceSessionId: 'owner',
				sourceOutputMaxChars: 250,
			});
		});

		it('does not populate dispatchPolicy when neither output cap nor other policy field is set', () => {
			const { deps, executeRun } = makeDeps();
			const svc = createCueDispatchService(deps);
			const sub = makeSub({ prompt: 'main' });

			svc.dispatchSubscription('owner', sub, createCueEvent('file.changed', 'my-sub'), 'src');

			expect(executeRun).toHaveBeenCalledTimes(1);
			expect(executeRun.mock.calls[0][15]).toBeUndefined();
		});
	});
});
