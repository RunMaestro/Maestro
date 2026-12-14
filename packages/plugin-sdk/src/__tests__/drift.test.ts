import { describe, it, expect } from 'vitest';

// Vendored copies that ship in this standalone package.
import {
	PLUGIN_CAPABILITIES,
	PLUGIN_TIERS,
	PLUGIN_CATEGORIES,
	PLUGIN_EVENT_TOPICS,
	HOST_METHODS,
	HOST_API,
	HOST_METHOD_CAPABILITY,
	HOST_API_VERSION,
	CREW_RESERVED_BUILTIN_PERSONA_SLUGS,
	CREW_PERSONA_PACK_BANTER_KINDS,
	CREW_PERSONA_PACK_ALLOWED_PLACEHOLDERS,
	CREW_PERSONA_PACK_LIMITS,
	PLUGIN_ID_PATTERN,
	PROTECTED_UI_SURFACES,
	UI_SURFACES,
	HOST_VIEW_SURFACES,
	MAX_HOST_VIEW_BLOCKS_BYTES,
	MAX_PANEL_POST_BYTES,
	serializedJsonByteLength,
	isPluginUiSurface,
	isProtectedUiSurface,
	validatePluginUiMount,
	capabilityRisk,
	isHostViewBlocks,
	describeCapability,
	isPluginCategory,
	validatePluginManifest,
} from '../index';

// The real host contracts (single source of truth). The relative depth from
// packages/plugin-sdk/src/__tests__/ to the worktree src/ is four levels up.
import {
	PLUGIN_CAPABILITIES as SRC_PLUGIN_CAPABILITIES,
	capabilityRisk as srcCapabilityRisk,
	describeCapability as srcDescribeCapability,
} from '../../../../src/shared/plugins/permissions';
import {
	PLUGIN_TIERS as SRC_PLUGIN_TIERS,
	PLUGIN_CATEGORIES as SRC_PLUGIN_CATEGORIES,
	PLUGIN_ID_PATTERN as SRC_PLUGIN_ID_PATTERN,
	isPluginCategory as srcIsPluginCategory,
	validatePluginManifest as srcValidatePluginManifest,
} from '../../../../src/shared/plugins/plugin-manifest';
import { PLUGIN_EVENT_TOPICS as SRC_PLUGIN_EVENT_TOPICS } from '../../../../src/shared/plugins/events';
import {
	HOST_API as SRC_HOST_API,
	HOST_METHODS as SRC_HOST_METHODS,
	HOST_METHOD_CAPABILITY as SRC_HOST_METHOD_CAPABILITY,
} from '../../../../src/shared/plugins/rpc-protocol';
import { HOST_API_VERSION as SRC_HOST_API_VERSION } from '../../../../src/shared/plugins/host-api';
import {
	CREW_PERSONA_PACK_ALLOWED_PLACEHOLDERS as SRC_CREW_PERSONA_PACK_ALLOWED_PLACEHOLDERS,
	CREW_PERSONA_PACK_BANTER_KINDS as SRC_CREW_PERSONA_PACK_BANTER_KINDS,
	CREW_PERSONA_PACK_LIMITS as SRC_CREW_PERSONA_PACK_LIMITS,
	CREW_RESERVED_BUILTIN_PERSONA_SLUGS as SRC_CREW_RESERVED_BUILTIN_PERSONA_SLUGS,
	HOST_VIEW_SURFACES as SRC_HOST_VIEW_SURFACES,
	MAX_HOST_VIEW_BLOCKS_BYTES as SRC_MAX_HOST_VIEW_BLOCKS_BYTES,
	MAX_PANEL_POST_BYTES as SRC_MAX_PANEL_POST_BYTES,
	PROTECTED_UI_SURFACES as SRC_PROTECTED_UI_SURFACES,
	UI_SURFACES as SRC_UI_SURFACES,
	isHostViewBlocks as srcIsHostViewBlocks,
	isPluginUiSurface as srcIsPluginUiSurface,
	isProtectedUiSurface as srcIsProtectedUiSurface,
	serializedJsonByteLength as srcSerializedJsonByteLength,
	validatePluginUiMount as srcValidatePluginUiMount,
} from '../../../../src/shared/plugins/contributions';

// This package VENDORS the frozen plugin contracts so it can publish standalone
// (no imports outside the package). That copy must never silently fall behind
// the host. This guard imports BOTH the vendored copies and the real sources and
// asserts parity; it fails the moment the host contract changes without this
// package being updated in lockstep.
describe('@maestro/plugin-sdk vendored-contract drift guard', () => {
	it('PLUGIN_CAPABILITIES matches the source vocabulary', () => {
		expect(PLUGIN_CAPABILITIES).toEqual(SRC_PLUGIN_CAPABILITIES);
	});

	it('PLUGIN_TIERS matches the source', () => {
		expect(PLUGIN_TIERS).toEqual(SRC_PLUGIN_TIERS);
	});

	it('PLUGIN_CATEGORIES and category guard match the source', () => {
		expect(PLUGIN_CATEGORIES).toEqual(SRC_PLUGIN_CATEGORIES);
		for (const category of PLUGIN_CATEGORIES) {
			expect(isPluginCategory(category)).toBe(srcIsPluginCategory(category));
		}
		expect(isPluginCategory('not-a-category')).toBe(srcIsPluginCategory('not-a-category'));
	});

	it('PLUGIN_EVENT_TOPICS matches the source catalog', () => {
		expect(PLUGIN_EVENT_TOPICS).toEqual(SRC_PLUGIN_EVENT_TOPICS);
	});

	it('HOST_METHODS matches the source method set', () => {
		expect(HOST_METHODS).toEqual(SRC_HOST_METHODS);
	});

	it('HOST_API and HOST_METHOD_CAPABILITY match the source capability table', () => {
		expect(HOST_API).toEqual(SRC_HOST_API);
		expect(HOST_METHOD_CAPABILITY).toEqual(SRC_HOST_METHOD_CAPABILITY);
	});

	it('HOST_API_VERSION matches the source and is pinned to 1.32.0', () => {
		expect(HOST_API_VERSION).toBe(SRC_HOST_API_VERSION);
		expect(HOST_API_VERSION).toBe('1.32.0');
	});

	it('crewPersonaPacks constants and Floor #8 ceilings match the source', () => {
		expect(CREW_RESERVED_BUILTIN_PERSONA_SLUGS).toEqual(SRC_CREW_RESERVED_BUILTIN_PERSONA_SLUGS);
		expect(CREW_RESERVED_BUILTIN_PERSONA_SLUGS).toHaveLength(15);
		expect(CREW_PERSONA_PACK_BANTER_KINDS).toEqual(SRC_CREW_PERSONA_PACK_BANTER_KINDS);
		expect(CREW_PERSONA_PACK_ALLOWED_PLACEHOLDERS).toEqual(
			SRC_CREW_PERSONA_PACK_ALLOWED_PLACEHOLDERS
		);
		expect(CREW_PERSONA_PACK_LIMITS).toEqual(SRC_CREW_PERSONA_PACK_LIMITS);
	});

	it('capability risk and descriptions match the source', () => {
		for (const capability of PLUGIN_CAPABILITIES) {
			expect(capabilityRisk(capability)).toBe(srcCapabilityRisk(capability));
			expect(describeCapability(capability)).toBe(srcDescribeCapability(capability));
		}
	});

	it('UI_SURFACES matches the source render-surface catalog', () => {
		expect(UI_SURFACES).toEqual(SRC_UI_SURFACES);
	});

	it('host view surfaces and serialized-block cap match the source', () => {
		expect(HOST_VIEW_SURFACES).toEqual(SRC_HOST_VIEW_SURFACES);
		expect(MAX_HOST_VIEW_BLOCKS_BYTES).toBe(SRC_MAX_HOST_VIEW_BLOCKS_BYTES);
	});

	it('panel-post byte cap matches the source', () => {
		expect(MAX_PANEL_POST_BYTES).toBe(SRC_MAX_PANEL_POST_BYTES);
	});

	it('serialized JSON byte measurement matches the source contract', () => {
		for (const value of [[], { blocks: [{ kind: 'text', content: '🪄' }] }]) {
			expect(serializedJsonByteLength(value)).toBe(srcSerializedJsonByteLength(value));
		}
	});

	it('host view block-shape validation matches the source contract', () => {
		for (const value of [
			[],
			{ blocks: [] },
			{ blocks: [], extra: true },
			{ viewType: 'decision', blocks: [] },
		]) {
			expect(isHostViewBlocks(value)).toBe(srcIsHostViewBlocks(value));
		}
	});

	it('trusted-chrome catalog and mount policy match the source', () => {
		expect(PROTECTED_UI_SURFACES).toEqual(SRC_PROTECTED_UI_SURFACES);
		for (const protectedSurface of PROTECTED_UI_SURFACES) {
			expect(isProtectedUiSurface(protectedSurface)).toBe(
				srcIsProtectedUiSurface(protectedSurface)
			);
			expect(isPluginUiSurface(protectedSurface)).toBe(srcIsPluginUiSurface(protectedSurface));
			expect(
				validatePluginUiMount({
					pluginId: 'com.acme',
					tier: 'ui:render-unsafe',
					target: protectedSurface,
				})
			).toEqual(
				srcValidatePluginUiMount({
					pluginId: 'com.acme',
					tier: 'ui:render-unsafe',
					target: protectedSurface,
				})
			);
		}
	});

	it('PLUGIN_ID_PATTERN source string matches', () => {
		expect(PLUGIN_ID_PATTERN.source).toBe(SRC_PLUGIN_ID_PATTERN.source);
	});

	it('validatePluginManifest agrees with the source on a malformed manifest', () => {
		const malformed = { id: '1nope', name: '', tier: 7, maestro: {} };
		expect(validatePluginManifest(malformed)).toEqual(srcValidatePluginManifest(malformed));
	});

	it('rejects impossible release dates in both vendored and host validators', () => {
		const base = {
			id: 'com.example.dated',
			name: 'Dated',
			version: '1.0.0',
			tier: 0,
			maestro: { minHostApi: HOST_API_VERSION },
		};
		for (const releaseDate of ['2026-02-30', '2026-04-31', '2025-02-29']) {
			const manifest = { ...base, releaseDate };
			expect(validatePluginManifest(manifest)).toEqual(srcValidatePluginManifest(manifest));
			expect(validatePluginManifest(manifest).manifest).toBeNull();
		}
		for (const releaseDate of ['2024-02-29', '0000-01-01']) {
			const manifest = { ...base, releaseDate };
			expect(validatePluginManifest(manifest)).toEqual(srcValidatePluginManifest(manifest));
			expect(validatePluginManifest(manifest).manifest).not.toBeNull();
		}
	});

	it('validatePluginManifest agrees with the source on a well-formed manifest with category', () => {
		const wellFormed = {
			id: 'com.example.transcript-reader',
			name: 'Transcript Reader',
			version: '0.1.0',
			tier: 1,
			maestro: { minHostApi: HOST_API_VERSION },
			entry: 'dist/entry.js',
			category: 'agents',
			permissions: [{ capability: 'transcripts:read', reason: 'Summarize the active session.' }],
		};

		expect(validatePluginManifest(wellFormed)).toEqual(srcValidatePluginManifest(wellFormed));
		expect(validatePluginManifest(wellFormed).manifest?.category).toBe('agents');
	});

	it('validatePluginManifest agrees with the source on an invalid category', () => {
		const invalidCategory = {
			id: 'com.example.transcript-reader',
			name: 'Transcript Reader',
			version: '0.1.0',
			tier: 1,
			maestro: { minHostApi: HOST_API_VERSION },
			entry: 'dist/entry.js',
			category: 'not-a-category',
			permissions: [{ capability: 'transcripts:read', reason: 'Summarize the active session.' }],
		};

		expect(validatePluginManifest(invalidCategory)).toEqual(
			srcValidatePluginManifest(invalidCategory)
		);
	});

	it('validatePluginManifest agrees with the source on the optional beta flag', () => {
		const base = {
			id: 'com.example.transcript-reader',
			name: 'Transcript Reader',
			version: '0.1.0',
			tier: 1,
			maestro: { minHostApi: HOST_API_VERSION },
			entry: 'dist/entry.js',
			permissions: [{ capability: 'transcripts:read', reason: 'Summarize the active session.' }],
		};

		const betaTrue = { ...base, beta: true };
		expect(validatePluginManifest(betaTrue)).toEqual(srcValidatePluginManifest(betaTrue));
		expect(validatePluginManifest(betaTrue).manifest?.beta).toBe(true);

		const betaFalse = { ...base, beta: false };
		expect(validatePluginManifest(betaFalse)).toEqual(srcValidatePluginManifest(betaFalse));
		expect(validatePluginManifest(betaFalse).manifest?.beta).toBeUndefined();

		const betaInvalid = { ...base, beta: 'yes' };
		expect(validatePluginManifest(betaInvalid)).toEqual(srcValidatePluginManifest(betaInvalid));
		expect(validatePluginManifest(betaInvalid).manifest).toBeNull();
	});

	it('validatePluginManifest agrees with the source on allowlist-scoped act verbs (Phase-4 promotion)', () => {
		const base = {
			id: 'com.example.act-plugin',
			name: 'Act Plugin',
			version: '0.1.0',
			tier: 1,
			maestro: { minHostApi: HOST_API_VERSION },
			entry: 'dist/entry.js',
		};
		// Well-formed: both act verbs carry an exact-member allowlist scope.
		const scoped = {
			...base,
			permissions: [
				{ capability: 'agents:dispatch', scope: 'agent-a,agent-b' },
				{ capability: 'process:spawn', scope: 'echo-tool' },
			],
		};
		expect(validatePluginManifest(scoped)).toEqual(srcValidatePluginManifest(scoped));
		expect(validatePluginManifest(scoped).manifest?.permissions).toHaveLength(2);

		// An UNSCOPED act-verb request is a wildcard: both copies must reject it.
		const unscoped = { ...base, permissions: [{ capability: 'agents:dispatch' }] };
		expect(validatePluginManifest(unscoped)).toEqual(srcValidatePluginManifest(unscoped));
		expect(validatePluginManifest(unscoped).manifest).toBeNull();

		// A pattern-shaped member must also be rejected identically.
		const wildcard = { ...base, permissions: [{ capability: 'process:spawn', scope: '*' }] };
		expect(validatePluginManifest(wildcard)).toEqual(srcValidatePluginManifest(wildcard));
		expect(validatePluginManifest(wildcard).manifest).toBeNull();
	});
});

import { MEDIA_LIMITS, MEDIA_MODEL_IDS, MEDIA_ERROR_CODES } from '../index';
import {
	MEDIA_LIMITS as SRC_MEDIA_LIMITS,
	MEDIA_MODEL_IDS as SRC_MEDIA_MODELS,
	MEDIA_ERROR_CODES as SRC_MEDIA_ERRORS,
} from '../../../../src/shared/plugins/media-tools';
it('media ceilings, model IDs and failure codes match the host', () => {
	expect(MEDIA_LIMITS).toEqual(SRC_MEDIA_LIMITS);
	expect(MEDIA_MODEL_IDS).toEqual(SRC_MEDIA_MODELS);
	expect(MEDIA_ERROR_CODES).toEqual(SRC_MEDIA_ERRORS);
});

describe('vendored services contract parity', () => {
	it('matches manifest parsing for closed provides/requires declarations', async () => {
		const host = await import('../../../../src/shared/plugins/services');
		const sdk = await import('../index');
		expect(sdk.SERVICE_LIMITS).toEqual(host.SERVICE_LIMITS);
		expect(sdk.SERVICE_ERROR_CODES).toEqual(host.SERVICE_ERROR_CODES);
		for (const version of [
			'1.0.0',
			'^1.0.0',
			'*',
			'>=1.0.0',
			'bad',
			'2.0.0',
			'1.0.0-beta',
			'1.00.0',
			'1.999999999999999999999.0',
			'^1.999999999999999999999.0',
		]) {
			const provided = { id: 'transcription', contract: host.TRANSCRIPTION_CONTRACT, version };
			const required = {
				id: 'voice',
				provider: 'example.media',
				service: 'transcription',
				contract: host.TRANSCRIPTION_CONTRACT,
				version,
				optional: true,
			};
			expect(sdk.parseServiceDeclarations([provided], [required], 1)).toEqual(
				host.parseServiceDeclarations([provided], [required], 1)
			);
		}
		const manifest = {
			id: 'example.plugin',
			name: 'Example',
			version: '1.0.0',
			tier: 1,
			entry: 'main.js',
			maestro: { minHostApi: '1.25.0' },
			provides: [{ id: 'transcription', contract: host.TRANSCRIPTION_CONTRACT, version: '1.0.0' }],
			requires: [
				{
					id: 'voice',
					provider: 'example.media',
					service: 'transcription',
					contract: host.TRANSCRIPTION_CONTRACT,
					version: '^1.0.0',
					optional: true,
				},
			],
		};
		for (const scope of ['example.media/transcription', 'example.media/*', undefined]) {
			const scoped = { ...manifest, permissions: [{ capability: 'services:call', scope }] };
			expect(validatePluginManifest(scoped)).toEqual(srcValidatePluginManifest(scoped));
		}
		expect(validatePluginManifest(manifest)).toEqual(srcValidatePluginManifest(manifest));
	});
});

import {
	PLUGIN_PRIMITIVE_ERRORS,
	PLUGIN_RECORD_KEY_PATTERN,
	PLUGIN_TOPIC_PATTERN,
	parsePluginEndpointScopes,
} from '../index';
import {
	PLUGIN_PRIMITIVE_ERRORS as SOURCE_PRIMITIVE_ERRORS,
	PLUGIN_RECORD_KEY_PATTERN as SOURCE_RECORD_KEY_PATTERN,
	PLUGIN_TOPIC_PATTERN as SOURCE_TOPIC_PATTERN,
	parsePluginEndpointScopes as sourceEndpointScopes,
} from '../../../../src/shared/plugins/primitives';
it('ships the exact generic error vocabulary and endpoint scope grammar', () => {
	expect(PLUGIN_PRIMITIVE_ERRORS).toEqual(SOURCE_PRIMITIVE_ERRORS);
	expect(PLUGIN_RECORD_KEY_PATTERN.source).toBe(SOURCE_RECORD_KEY_PATTERN.source);
	expect(PLUGIN_RECORD_KEY_PATTERN.flags).toBe(SOURCE_RECORD_KEY_PATTERN.flags);
	expect(PLUGIN_TOPIC_PATTERN.source).toBe(SOURCE_TOPIC_PATTERN.source);
	expect(PLUGIN_TOPIC_PATTERN.flags).toBe(SOURCE_TOPIC_PATTERN.flags);
	for (const value of [
		'none',
		'fixture.example:993',
		'fixture.example:993,second.example:443',
		'*',
		'localhost:993',
		undefined,
	])
		expect(parsePluginEndpointScopes(value)).toEqual(sourceEndpointScopes(value));
	for (const value of [
		'Fixture.example:993',
		'1.2.3.4:993',
		'fixture.example.:993',
		'a.localhost:443',
		'fixture.example:0',
		'fixture.example:65536',
		'fixture.example:0993',
		'fixture.example:993,fixture.example:993',
		'0x7f.1:993',
		'127.0x1:993',
		'example.123:993',
		'example.0xff:993',
		Array.from({ length: 17 }, (_, i) => `h${i}.example:443`).join(','),
		'a'.repeat(4201),
	]) {
		expect(parsePluginEndpointScopes(value)).toBeNull();
		expect(sourceEndpointScopes(value)).toBeNull();
	}
	for (const value of ['imap2.example:993', '0x7f.example:993', '123.example:993']) {
		expect(parsePluginEndpointScopes(value)).toEqual([value]);
		expect(sourceEndpointScopes(value)).toEqual([value]);
	}
});
