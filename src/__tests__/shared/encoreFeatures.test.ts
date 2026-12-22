/**
 * @file encoreFeatures.test.ts
 * @description Tests for the canonical Encore Feature defaults and resolver.
 */

import { describe, it, expect } from 'vitest';
import {
	ENCORE_FEATURE_DEFAULTS,
	isEncoreFeatureEnabled,
	requireEncoreFeature,
	resolveEncoreFeatures,
} from '../../shared/encoreFeatureDefaults';

describe('ENCORE_FEATURE_DEFAULTS', () => {
	it('ships every graduated feature on', () => {
		expect(ENCORE_FEATURE_DEFAULTS).toMatchObject({
			directorNotes: true,
			usageStats: true,
			symphony: true,
			maestroCue: true,
			quickChat: true,
		});
	});

	it('ships the Throughput Gauge off', () => {
		expect(ENCORE_FEATURE_DEFAULTS.throughputGauge).toBe(false);
	});

	it('ignores the retired Ensemble flag in saved settings', () => {
		expect(ENCORE_FEATURE_DEFAULTS).not.toHaveProperty('ensemble');
		expect(resolveEncoreFeatures({ ensemble: true, symphony: false })).not.toHaveProperty(
			'ensemble'
		);
		expect(resolveEncoreFeatures({ ensemble: true, symphony: false }).symphony).toBe(false);
	});

	it('ships Dataview off', () => {
		expect(ENCORE_FEATURE_DEFAULTS.dataview).toBe(false);
	});

	it('ships Sketch Book off', () => {
		expect(ENCORE_FEATURE_DEFAULTS.sketchBook).toBe(false);
		expect(resolveEncoreFeatures(undefined).sketchBook).toBe(false);
	});

	it('has no Federation flag: Federation is built in and opportunistic', () => {
		expect(ENCORE_FEATURE_DEFAULTS).not.toHaveProperty('federation');
	});

	it('ships Prompt Links off: a link that runs a prompt must be asked for', () => {
		expect(ENCORE_FEATURE_DEFAULTS.promptLinks).toBe(false);
	});
});

describe('resolveEncoreFeatures', () => {
	it('returns the defaults when nothing is persisted', () => {
		expect(resolveEncoreFeatures(undefined)).toEqual(ENCORE_FEATURE_DEFAULTS);
		expect(resolveEncoreFeatures(null)).toEqual(ENCORE_FEATURE_DEFAULTS);
		expect(resolveEncoreFeatures({})).toEqual(ENCORE_FEATURE_DEFAULTS);
	});

	it('honors a flag the user switched off', () => {
		expect(resolveEncoreFeatures({ maestroCue: false })).toEqual({
			...ENCORE_FEATURE_DEFAULTS,
			maestroCue: false,
		});
	});

	it('leaves a flag the stored object predates at its default', () => {
		// A settings file written before a flag existed must not read as off.
		const stored = { symphony: false };
		expect(resolveEncoreFeatures(stored)).toEqual({
			...ENCORE_FEATURE_DEFAULTS,
			symphony: false,
		});
	});

	it('ignores non-boolean values rather than coercing them', () => {
		const resolved = resolveEncoreFeatures({
			directorNotes: 'false',
			usageStats: 0,
			maestroCue: null,
		});
		expect(resolved).toEqual(ENCORE_FEATURE_DEFAULTS);
	});

	it('drops keys that are not Encore flags', () => {
		const resolved = resolveEncoreFeatures({ telepathy: true }) as unknown as Record<
			string,
			unknown
		>;
		expect(resolved.telepathy).toBeUndefined();
		expect(resolved).toEqual(ENCORE_FEATURE_DEFAULTS);
	});

	it('drops the retired recall flag users still have persisted: Search is built in', () => {
		const resolved = resolveEncoreFeatures({ recall: false }) as unknown as Record<string, unknown>;
		expect(resolved.recall).toBeUndefined();
		expect(resolved).toEqual(ENCORE_FEATURE_DEFAULTS);
	});

	it('does not mutate the shared default object', () => {
		const resolved = resolveEncoreFeatures({ symphony: false });
		expect(resolved).not.toBe(ENCORE_FEATURE_DEFAULTS);
		expect(ENCORE_FEATURE_DEFAULTS.symphony).toBe(true);
	});
});

describe('isEncoreFeatureEnabled / requireEncoreFeature', () => {
	const storeWith = (encoreFeatures: unknown) => ({
		get: (key: string) => (key === 'encoreFeatures' ? encoreFeatures : undefined),
	});

	it('reads through the defaults, so an unsaved default-on flag is on', () => {
		expect(isEncoreFeatureEnabled(storeWith(undefined), 'maestroCue')).toBe(true);
		expect(isEncoreFeatureEnabled(storeWith(undefined), 'coworking')).toBe(false);
		expect(isEncoreFeatureEnabled(storeWith({ maestroCue: false }), 'maestroCue')).toBe(false);
	});

	it('throws the given code only when the flag is off', () => {
		expect(() =>
			requireEncoreFeature(storeWith({ symphony: true }), 'symphony', 'X')
		).not.toThrow();
		expect(() => requireEncoreFeature(storeWith({ symphony: false }), 'symphony', 'X')).toThrow(
			new Error('X')
		);
	});
});
