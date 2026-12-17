/**
 * @file stableLink.test.ts
 * @description The stable link's pure rules: unguessable slugs and write keys,
 * which stored values count, which tunnel origins the relay may forward to, and
 * where the access token goes (the fragment, never the path).
 */

import { describe, it, expect } from 'vitest';
import {
	STABLE_LINK_BASE_URL,
	describeStableLinkBlocker,
	generateStableLinkConfig,
	generateStableLinkKey,
	generateStableLinkSlug,
	isStableLinkAction,
	isStableLinkSlug,
	readStableLinkConfig,
	relayOriginFromTunnelUrl,
	stableLinkApiUrl,
	stableLinkUrl,
} from '../../shared/stableLink';

const SLUG = '3f2a9c1e-7b4d-4e8f-9a6b-1c2d3e4f5a6b-AbCdEfGhIjKlMnOpQrStUvWx';
const KEY = 'a'.repeat(43);

describe('stable link identity', () => {
	it('makes a slug of a UUID v4 plus 24 base62 characters', () => {
		const slug = generateStableLinkSlug();
		expect(slug).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}-[A-Za-z0-9]{24}$/
		);
		expect(isStableLinkSlug(slug)).toBe(true);
	});

	it('never repeats a slug or a key', () => {
		const slugs = new Set(Array.from({ length: 200 }, generateStableLinkSlug));
		const keys = new Set(Array.from({ length: 200 }, generateStableLinkKey));
		expect(slugs.size).toBe(200);
		expect(keys.size).toBe(200);
	});

	it('makes a 43-character base64url write key (32 bytes)', () => {
		expect(generateStableLinkKey()).toMatch(/^[A-Za-z0-9_-]{43}$/);
	});

	it('reads back a generated config', () => {
		const config = generateStableLinkConfig();
		expect(readStableLinkConfig(config)).toEqual(config);
	});

	it.each([
		['nothing', undefined],
		['a string', 'abc'],
		['a short slug', { slug: 'abc', key: KEY }],
		['a short key', { slug: SLUG, key: 'short' }],
		['an uppercase UUID', { slug: SLUG.toUpperCase(), key: KEY }],
	])('rejects %s', (_label, value) => {
		expect(readStableLinkConfig(value)).toBeNull();
	});
});

describe('relayOriginFromTunnelUrl', () => {
	it('keeps only the origin of a quick tunnel URL', () => {
		expect(relayOriginFromTunnelUrl('https://brave-fox-12.trycloudflare.com/tok')).toBe(
			'https://brave-fox-12.trycloudflare.com'
		);
	});

	it.each([
		['a named tunnel hostname', 'https://maestro.example.com'],
		['plain http', 'http://abc.trycloudflare.com'],
		['a lookalike domain', 'https://abc.trycloudflare.com.evil.net'],
		['a port', 'https://abc.trycloudflare.com:8443'],
		['garbage', 'not a url'],
		['null', null],
	])('refuses %s', (_label, url) => {
		expect(relayOriginFromTunnelUrl(url)).toBeNull();
	});
});

describe('stable link URLs', () => {
	it('puts the access token in the fragment, which browsers never send', () => {
		const url = stableLinkUrl(SLUG, 'tok-123');
		expect(url).toBe(`${STABLE_LINK_BASE_URL}/r/${SLUG}#tok-123`);
		expect(new URL(url).pathname).not.toContain('tok-123');
	});

	it('honors a different base URL without doubling the slash', () => {
		expect(stableLinkUrl(SLUG, 't', 'https://preview.example.dev/')).toBe(
			`https://preview.example.dev/r/${SLUG}#t`
		);
		expect(stableLinkApiUrl(SLUG, 'https://preview.example.dev/')).toBe(
			`https://preview.example.dev/api/relay/${SLUG}`
		);
	});
});

describe('actions and blockers', () => {
	it('knows the three actions', () => {
		expect(['on', 'off', 'rotate'].every(isStableLinkAction)).toBe(true);
		expect(isStableLinkAction('delete')).toBe(false);
	});

	it('explains each blocker, and says nothing when there is none', () => {
		expect(describeStableLinkBlocker('persistent-link-off')).toMatch(/Persistent Web Link/);
		expect(describeStableLinkBlocker('named-tunnel')).toMatch(/your own domain/);
		expect(describeStableLinkBlocker(null)).toBeNull();
	});
});
