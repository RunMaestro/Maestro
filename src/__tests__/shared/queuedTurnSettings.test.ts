/**
 * @file queuedTurnSettings.test.ts
 * @description `withQueuedTurnOverrides()`: a Federation sender's own tab chips laid onto the
 * queued item a desktop host builds from its own tab, for that one message; and
 * `queuedItemRunsReadOnly()`, the one read-only rule every dispatch path asks.
 */

import { describe, expect, it } from 'vitest';
import {
	captureQueuedTurnSettings,
	queuedCyberAccessProgram,
	queuedItemRunsReadOnly,
	queuedTurnOverrides,
	withQueuedTurnOverrides,
	withQueuedTurnTarget,
	withWireTurnSettings,
} from '../../shared/queuedTurnSettings';
import { parseQueuedTurnEdit, type TurnOverrides } from '../../shared/maestro-lib/client/types';
import type { AutoRouteStamp } from '../../shared/autoTurn';

const item = {
	id: 'q1',
	turnSettings: { model: 'sonnet', effort: 'low' },
	readOnlyMode: false,
};

describe('withQueuedTurnOverrides', () => {
	it('returns the item untouched without overrides', () => {
		expect(withQueuedTurnOverrides(item, undefined)).toBe(item);
	});

	it('replaces the captured model and effort, one at a time', () => {
		expect(withQueuedTurnOverrides(item, { model: 'opus' }).turnSettings).toEqual({
			model: 'opus',
			effort: 'low',
			runOn: { type: 'provider' },
		});
		expect(withQueuedTurnOverrides(item, { effort: 'high' }).turnSettings).toEqual({
			model: 'sonnet',
			effort: 'high',
		});
		// The item it was built from is not changed.
		expect(item.turnSettings).toEqual({ model: 'sonnet', effort: 'low' });
	});

	it('records the sender read-only choice either way, so it can lift the tab chip', () => {
		const on = withQueuedTurnOverrides(item, { readOnly: true });
		expect(on).toMatchObject({ readOnlyMode: true, turnReadOnly: true });
		const off = withQueuedTurnOverrides({ ...item, readOnlyMode: true }, { readOnly: false });
		expect(off).toMatchObject({ readOnlyMode: false, turnReadOnly: false });
		expect(withQueuedTurnOverrides(item, { model: 'opus' })).not.toHaveProperty('turnReadOnly');
	});

	it('records the sender save to History choice', () => {
		expect(withQueuedTurnOverrides(item, { saveToHistory: false }).turnSaveToHistory).toBe(false);
		expect(withQueuedTurnOverrides(item, { saveToHistory: true }).turnSaveToHistory).toBe(true);
		expect(withQueuedTurnOverrides(item, { model: 'opus' })).not.toHaveProperty(
			'turnSaveToHistory'
		);
	});

	it('carries the Auto Drive mark onto the item and back off it', () => {
		const marked = withQueuedTurnOverrides(item, { autoDrive: true });
		expect(marked.autoDrive).toBe(true);
		expect(queuedTurnOverrides(marked)).toMatchObject({ autoDrive: true });
		expect(queuedTurnOverrides(item) ?? {}).not.toHaveProperty('autoDrive');
	});

	it('leaves turnSettings alone when only read-only is overridden', () => {
		expect(withQueuedTurnOverrides(item, { readOnly: true }).turnSettings).toBe(item.turnSettings);
	});
});

describe("a sender's overrides on a message frozen on a Local Models source", () => {
	const source = { type: 'source' as const, endpointId: 'ep-ollama', model: 'qwen3:latest' };
	const provider = { type: 'provider' as const };
	const route = { engine: 'jev', tier: 'low', effort: 'low' } as unknown as AutoRouteStamp;
	const frozen = {
		provider: 'claude-code' as const,
		model: 'opus',
		effort: 'low',
		runOn: source,
		routing: { runOn: source },
	};
	const settingsOf = (turnSettings: object, overrides: TurnOverrides) =>
		withQueuedTurnOverrides({ turnSettings }, overrides).turnSettings;

	it('keeps the provider and the place when only effort or the program changes', () => {
		expect(settingsOf(frozen, { effort: 'high' })).toEqual({ ...frozen, effort: 'high' });
		expect(settingsOf(frozen, { cyberAccessProgram: 'standard' })).toEqual({
			...frozen,
			cyberAccessProgram: 'standard',
		});
	});

	it('runs on the provider when the sender names another model', () => {
		expect(settingsOf(frozen, { model: 'sonnet' })).toEqual({
			...frozen,
			model: 'sonnet',
			runOn: provider,
			routing: { runOn: provider },
		});
	});

	it('stays on the source when the sender echoes the frozen model, or names Auto', () => {
		expect(settingsOf(frozen, { model: 'opus', effort: 'high' })).toEqual({
			...frozen,
			effort: 'high',
		});
		expect(settingsOf(frozen, { model: 'auto' })).toEqual({ ...frozen, model: 'auto' });
	});

	it("keeps the router's answer while the message stays on Auto, and drops it off Auto", () => {
		const routed = { ...frozen, model: 'auto', route };
		expect(settingsOf(routed, { effort: 'high' })).toEqual({ ...routed, effort: 'high' });
		expect(settingsOf(routed, { model: 'sonnet' })).not.toHaveProperty('route');
		// The item it was built from is not changed.
		expect(routed.route).toBe(route);
	});
});

describe('the Codex Cyber Access Program of a queued message', () => {
	it('captures the tab choice over the agent, and "none set" as null, for Codex only', () => {
		const agent = { toolType: 'codex', cyberAccessProgram: 'daybreak_blue' } as const;
		expect(captureQueuedTurnSettings({ cyberAccessProgram: 'standard' }, agent)).toMatchObject({
			cyberAccessProgram: 'standard',
		});
		expect(captureQueuedTurnSettings({}, agent).cyberAccessProgram).toBe('daybreak_blue');
		expect(captureQueuedTurnSettings({}, { toolType: 'codex' }).cyberAccessProgram).toBeNull();
		expect(captureQueuedTurnSettings({}, { toolType: 'claude-code' })).not.toHaveProperty(
			'cyberAccessProgram'
		);
	});

	it('uses the live value only for an item queued before the field existed', () => {
		expect(queuedCyberAccessProgram({ model: 'm' }, 'daybreak_blue')).toBe('daybreak_blue');
		expect(queuedCyberAccessProgram({ cyberAccessProgram: null }, 'daybreak_blue')).toBeUndefined();
		expect(queuedCyberAccessProgram({ cyberAccessProgram: 'standard' }, 'daybreak_blue')).toBe(
			'standard'
		);
	});

	it('goes to a host as an override and comes back onto the item there', () => {
		const queued = { ...item, turnSettings: { cyberAccessProgram: 'standard' as const } };
		const overrides = queuedTurnOverrides(queued);
		expect(overrides).toEqual({ cyberAccessProgram: 'standard' });
		expect(withQueuedTurnOverrides(item, overrides).turnSettings).toEqual({
			model: 'sonnet',
			effort: 'low',
			cyberAccessProgram: 'standard',
		});
	});
});

describe('queuedItemRunsReadOnly', () => {
	const readOnlyTab = { readOnlyMode: true };
	const planTab = { permissionMode: 'readonly' };
	const openTab = { readOnlyMode: false, permissionMode: 'full' };

	it('follows the item flag or the tab when the sender made no choice', () => {
		expect(queuedItemRunsReadOnly({}, openTab)).toBe(false);
		expect(queuedItemRunsReadOnly({ readOnlyMode: true }, openTab)).toBe(true);
		expect(queuedItemRunsReadOnly({}, readOnlyTab)).toBe(true);
		expect(queuedItemRunsReadOnly({ readOnlyMode: false }, planTab)).toBe(true);
		expect(queuedItemRunsReadOnly(undefined, undefined)).toBe(false);
	});

	it('lets the sender choice decide over the tab, both ways', () => {
		expect(queuedItemRunsReadOnly({ turnReadOnly: false, readOnlyMode: false }, readOnlyTab)).toBe(
			false
		);
		expect(queuedItemRunsReadOnly({ turnReadOnly: false }, planTab)).toBe(false);
		expect(queuedItemRunsReadOnly({ turnReadOnly: true }, openTab)).toBe(true);
	});
});

describe('an edit to a message frozen on a Local Models source', () => {
	const source = { type: 'source' as const, endpointId: 'ep-ollama', model: 'qwen3:latest' };
	const frozen = {
		provider: 'claude-code' as const,
		model: 'opus',
		effort: 'low',
		runOn: source,
		routing: { runOn: source },
	};

	it('moves the message and the place Auto reads together', () => {
		expect(withQueuedTurnTarget(frozen, { type: 'provider' })).toEqual({
			...frozen,
			runOn: { type: 'provider' },
			routing: { runOn: { type: 'provider' } },
		});
	});

	it('keeps what the wire does not carry when the edit names no place', () => {
		expect(withWireTurnSettings(frozen, { model: 'opus', effort: 'low' })).toEqual(frozen);
		// A field left out is the default; the source still holds.
		expect(withWireTurnSettings(frozen, { effort: 'high' })).toEqual({
			...frozen,
			model: undefined,
			effort: 'high',
		});
	});

	it('takes the provider off the wire as a place, and never a source', () => {
		const parsed = (runOn: unknown) =>
			parseQueuedTurnEdit({ text: 'x', turnSettings: { model: 'sonnet', runOn } });
		expect(parsed({ type: 'provider' })).toEqual({
			edit: { text: 'x', turnSettings: { model: 'sonnet', runOn: { type: 'provider' } } },
		});
		expect(parsed(source)).toEqual({ edit: { text: 'x', turnSettings: { model: 'sonnet' } } });
	});

	it('leaves the source when the edit names the provider', () => {
		expect(
			withWireTurnSettings(frozen, { model: 'sonnet', runOn: { type: 'provider' } })
		).toMatchObject({
			provider: 'claude-code',
			model: 'sonnet',
			runOn: { type: 'provider' },
			routing: { runOn: { type: 'provider' } },
		});
	});
});
