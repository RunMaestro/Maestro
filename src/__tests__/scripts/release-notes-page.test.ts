/**
 * @file release-notes-page.test.ts
 * @description Guards what the public release notes page shows.
 */

import { describe, expect, it } from 'vitest';
import { releaseNotesPage } from '../../../scripts/lib/release-notes-page.mjs';

const release = (tag: string, extra = {}) => ({
	tag_name: tag,
	name: `${tag} | Title of ${tag}`,
	body: `Notes of ${tag}`,
	draft: false,
	prerelease: false,
	published_at: '2026-12-26T18:59:47Z',
	...extra,
});

describe('releaseNotesPage', () => {
	it('never shows a draft or a release candidate', () => {
		const page = releaseNotesPage([
			release('v1.0.8', { draft: true, published_at: null }),
			release('v1.1.5-RC', { prerelease: true }),
			release('v1.1.6-RC'),
			release('v1.0.7'),
		]);
		expect(page).toContain('**Latest: v1.0.7**');
		expect(page).not.toMatch(/1\.0\.8|1\.1\./);
	});

	it('gives the notes of the newest patch in a line and lists the older ones', () => {
		const page = releaseNotesPage([release('v1.0.9'), release('v1.0.10'), release('v0.17.8')]);
		expect(page).toContain('## v1.0.x - Title of v1.0.10');
		expect(page).toContain('Notes of v1.0.10');
		expect(page).not.toContain('Notes of v1.0.9');
		expect(page).toContain('- **v1.0.9** (December 26, 2026) - Title of v1.0.9');
		expect(page.indexOf('## v1.0.x')).toBeLessThan(page.indexOf('## v0.17.x'));
	});

	it('dates releases in UTC wherever it runs', () => {
		const page = releaseNotesPage([release('v1.0.7', { published_at: '2026-12-26T01:00:00Z' })]);
		expect(page).toContain('Released December 26, 2026');
	});

	it('leaves out the changelog link and accepts a release with no name or notes', () => {
		const body = 'Good news\n\n**Full Changelog**: https://example.com/compare';
		expect(releaseNotesPage([release('v1.0.7', { body })])).not.toContain('Full Changelog');
		const bare = releaseNotesPage([release('v1.0.7', { name: null, body: null })]);
		expect(bare).toContain('## v1.0.x\n');
	});
});
