import { describe, it, expect, beforeEach } from 'vitest';
import {
	compactTokens,
	highlightCodeToTokenLines,
	readCachedTokenLines,
	TOKEN_CACHE_MAX_CODE_LEN,
	__resetTokenCacheForTests,
	__getTokenCacheStatsForTests,
} from '../../../../renderer/utils/shiki/tokenize';

describe('shiki/tokenize', () => {
	beforeEach(() => {
		__resetTokenCacheForTests();
	});

	describe('compactTokens', () => {
		it('coalesces adjacent tokens with identical color and fontStyle', () => {
			const compacted = compactTokens([
				[
					{ content: 'foo', color: '#ff0000', fontStyle: 0 },
					{ content: 'bar', color: '#ff0000', fontStyle: undefined },
					{ content: 'baz', color: '#00ff00', fontStyle: 0 },
				],
			]);

			expect(compacted).toEqual([
				[
					{ content: 'foobar', color: '#ff0000' },
					{ content: 'baz', color: '#00ff00' },
				],
			]);
		});

		it('keeps adjacent tokens separate when color or fontStyle differ', () => {
			const compacted = compactTokens([
				[
					{ content: 'a', color: '#ff0000', fontStyle: 1 },
					{ content: 'b', color: '#ff0000', fontStyle: 2 },
					{ content: 'c', color: '#00ff00', fontStyle: 2 },
				],
			]);

			expect(compacted).toEqual([
				[
					{ content: 'a', color: '#ff0000', fontStyle: 1 },
					{ content: 'b', color: '#ff0000', fontStyle: 2 },
					{ content: 'c', color: '#00ff00', fontStyle: 2 },
				],
			]);
		});

		it('folds plain whitespace-only tokens into adjacent plain-fontStyle tokens without losing characters', () => {
			const compacted = compactTokens([
				[
					{ content: '    ' },
					{ content: 'const', color: '#ff7b72', fontStyle: 0 },
					{ content: ' ' },
					{ content: 'x', color: '#79c0ff', fontStyle: 0 },
					{ content: '   ' },
					{ content: '=', color: '#ff7b72', fontStyle: 0 },
					{ content: ' ' },
					{ content: '1', color: '#79c0ff', fontStyle: 0 },
					{ content: ';' },
				],
			]);

			expect(compacted[0]).toEqual([
				{ content: '    const ', color: '#ff7b72' },
				{ content: 'x   ', color: '#79c0ff' },
				{ content: '= ', color: '#ff7b72' },
				{ content: '1', color: '#79c0ff' },
				{ content: ';' },
			]);
			expect(compacted[0].map((t) => t.content).join('')).toBe('    const x   = 1;');
		});

		it('does not fold plain whitespace into italic/bold/underlined tokens', () => {
			const compacted = compactTokens([
				[
					{ content: '  ' },
					{ content: '// comment', color: '#8b949e', fontStyle: 1 },
					{ content: ' ' },
					{ content: 'next', color: '#c9d1d9', fontStyle: 0 },
				],
			]);

			expect(compacted[0]).toEqual([
				{ content: '  ' },
				{ content: '// comment', color: '#8b949e', fontStyle: 1 },
				{ content: ' next', color: '#c9d1d9' },
			]);
		});

		it('drops empty-content tokens and preserves empty lines', () => {
			const compacted = compactTokens([
				[],
				[
					{ content: '', color: '#fff' },
					{ content: 'ok', color: '#fff' },
					{ content: '', color: '#fff' },
				],
			]);

			expect(compacted).toEqual([[], [{ content: 'ok', color: '#fff' }]]);
		});
	});

	describe('token cache limit', () => {
		it('raises TOKEN_CACHE_MAX_CODE_LEN to 512 KB', () => {
			expect(TOKEN_CACHE_MAX_CODE_LEN).toBe(512 * 1024);
		});

		it('caches files larger than the old 64 KB cap (e.g. 100 KB) for synchronous hits', async () => {
			const line = 'export const value: number = 42;\n';
			const largeCode = line.repeat(3200); // ~105 KB
			expect(largeCode.length).toBeGreaterThan(65_536);
			expect(largeCode.length).toBeLessThan(TOKEN_CACHE_MAX_CODE_LEN);

			expect(readCachedTokenLines('dark', 'typescript', largeCode)).toBeNull();
			const lines = await highlightCodeToTokenLines(largeCode, 'typescript', 'dark', 'test');
			expect(lines).not.toBeNull();
			expect(__getTokenCacheStatsForTests().entries).toBe(1);

			const syncHit = readCachedTokenLines('dark', 'typescript', largeCode);
			expect(syncHit).toBe(lines);
		});
	});
});
