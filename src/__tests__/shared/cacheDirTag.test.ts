import { describe, it, expect } from 'vitest';
import {
	CACHEDIR_TAG_FILE,
	isCacheTaggedListing,
	withoutCacheTaggedPaths,
} from '../../shared/cacheDirTag';

describe('isCacheTaggedListing', () => {
	it('matches the exact marker name only', () => {
		expect(isCacheTaggedListing(['a.md', CACHEDIR_TAG_FILE])).toBe(true);
		expect(isCacheTaggedListing(['cachedir.tag', 'CACHEDIR.TAG.md', 'a.md'])).toBe(false);
		expect(isCacheTaggedListing([])).toBe(false);
	});
});

describe('withoutCacheTaggedPaths', () => {
	it('drops everything under a tagged folder and keeps its siblings', () => {
		expect(
			withoutCacheTaggedPaths([
				'plan.md',
				'Working/REPORT.md',
				'Working/target/CACHEDIR.TAG',
				'Working/target/debug/build/x/README.md',
				'Working/target-notes.md',
			])
		).toEqual(['plan.md', 'Working/REPORT.md', 'Working/target-notes.md']);
	});

	it('accepts the ./ prefix a remote find prints and returns the input form', () => {
		expect(withoutCacheTaggedPaths(['./a.md', './cache/CACHEDIR.TAG', './cache/b.md'])).toEqual([
			'./a.md',
		]);
	});

	it('ignores a tag at the scan root', () => {
		expect(withoutCacheTaggedPaths(['CACHEDIR.TAG', 'plan.md'])).toEqual([
			'CACHEDIR.TAG',
			'plan.md',
		]);
	});
});
