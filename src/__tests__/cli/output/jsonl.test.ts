/**
 * @file jsonl.test.ts
 * @description Tests for CLI JSONL output functions
 *
 * Tests all JSONL event emitters used for machine-parseable CLI output.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { emitJsonl, emitError } from '../../../cli/output/jsonl';

describe('jsonl output', () => {
	let consoleSpy: ReturnType<typeof vi.spyOn>;
	let dateNowSpy: ReturnType<typeof vi.spyOn>;
	const mockTimestamp = 1702000000000;

	beforeEach(() => {
		consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(mockTimestamp);
	});

	afterEach(() => {
		consoleSpy.mockRestore();
		dateNowSpy.mockRestore();
	});

	describe('emitJsonl', () => {
		it('should emit a JSON line with timestamp', () => {
			emitJsonl({ type: 'test', data: 'value' });

			expect(consoleSpy).toHaveBeenCalledTimes(1);
			const output = consoleSpy.mock.calls[0][0];
			const parsed = JSON.parse(output);

			expect(parsed.type).toBe('test');
			expect(parsed.data).toBe('value');
			expect(parsed.timestamp).toBe(mockTimestamp);
		});

		it('should emit valid JSON', () => {
			emitJsonl({ type: 'test', nested: { a: 1, b: [2, 3] } });

			const output = consoleSpy.mock.calls[0][0];
			expect(() => JSON.parse(output)).not.toThrow();
		});

		it('should handle special characters in values', () => {
			emitJsonl({ type: 'test', message: 'Hello "world"\nNew line\ttab' });

			const output = consoleSpy.mock.calls[0][0];
			const parsed = JSON.parse(output);
			expect(parsed.message).toBe('Hello "world"\nNew line\ttab');
		});

		it('should preserve all event properties', () => {
			const event = {
				type: 'custom',
				stringProp: 'value',
				numberProp: 42,
				boolProp: true,
				nullProp: null,
				arrayProp: [1, 2, 3],
				objectProp: { nested: true },
			};

			emitJsonl(event);

			const output = consoleSpy.mock.calls[0][0];
			const parsed = JSON.parse(output);

			expect(parsed.type).toBe('custom');
			expect(parsed.stringProp).toBe('value');
			expect(parsed.numberProp).toBe(42);
			expect(parsed.boolProp).toBe(true);
			expect(parsed.nullProp).toBe(null);
			expect(parsed.arrayProp).toEqual([1, 2, 3]);
			expect(parsed.objectProp).toEqual({ nested: true });
		});

		it('should add timestamp even if event already has one', () => {
			// The timestamp is always added with current Date.now()
			emitJsonl({ type: 'test', timestamp: 999 });

			const output = consoleSpy.mock.calls[0][0];
			const parsed = JSON.parse(output);
			// The new timestamp should override any existing one
			expect(parsed.timestamp).toBe(mockTimestamp);
		});
	});

	describe('emitError', () => {
		it('should emit error event with message', () => {
			emitError('Something went wrong');

			const output = consoleSpy.mock.calls[0][0];
			const parsed = JSON.parse(output);

			expect(parsed.type).toBe('error');
			expect(parsed.message).toBe('Something went wrong');
			expect(parsed.timestamp).toBe(mockTimestamp);
		});

		it('should emit error event with message and code', () => {
			emitError('Connection failed', 'ERR_CONNECTION');

			const output = consoleSpy.mock.calls[0][0];
			const parsed = JSON.parse(output);

			expect(parsed.type).toBe('error');
			expect(parsed.message).toBe('Connection failed');
			expect(parsed.code).toBe('ERR_CONNECTION');
		});

		it('should emit error event without code when not provided', () => {
			emitError('Simple error');

			const output = consoleSpy.mock.calls[0][0];
			const parsed = JSON.parse(output);

			expect(parsed.type).toBe('error');
			expect(parsed.message).toBe('Simple error');
			expect(parsed.code).toBeUndefined();
		});

		it('should handle empty error message', () => {
			emitError('');

			const output = consoleSpy.mock.calls[0][0];
			const parsed = JSON.parse(output);

			expect(parsed.type).toBe('error');
			expect(parsed.message).toBe('');
		});
	});

	describe('JSON output format', () => {
		it('should output single line JSON (no newlines in output)', () => {
			emitJsonl({ type: 'test', data: 'multiline\nvalue' });

			const output = consoleSpy.mock.calls[0][0];
			// The output itself should be a single line (newline is inside the JSON string)
			expect(output.split('\n')).toHaveLength(1);
		});

		it('should produce parseable JSON for emitError and emitJsonl', () => {
			const events = [() => emitError('error'), () => emitJsonl({ type: 'custom', ok: true })];

			events.forEach((emitFn, index) => {
				consoleSpy.mockClear();
				emitFn();
				const output = consoleSpy.mock.calls[0][0];
				expect(
					() => JSON.parse(output),
					`Event at index ${index} should produce valid JSON`
				).not.toThrow();
			});
		});
	});

	describe('edge cases', () => {
		it('should handle unicode characters', () => {
			emitError('错误: 发生了问题 🔥');

			const output = consoleSpy.mock.calls[0][0];
			const parsed = JSON.parse(output);

			expect(parsed.message).toBe('错误: 发生了问题 🔥');
		});

		it('should handle very long strings', () => {
			const longString = 'a'.repeat(10000);
			emitError(longString);

			const output = consoleSpy.mock.calls[0][0];
			const parsed = JSON.parse(output);

			expect(parsed.message).toBe(longString);
		});

		it('should handle special JSON characters in strings', () => {
			emitError('Backslash: \\ Quote: " Tab: \t Newline: \n');

			const output = consoleSpy.mock.calls[0][0];
			const parsed = JSON.parse(output);

			expect(parsed.message).toContain('\\');
			expect(parsed.message).toContain('"');
			expect(parsed.message).toContain('\t');
			expect(parsed.message).toContain('\n');
		});

		it('should handle negative numbers', () => {
			emitJsonl({ type: 'metric', taskIndex: -1, elapsedMs: -100 });

			const output = consoleSpy.mock.calls[0][0];
			const parsed = JSON.parse(output);

			expect(parsed.taskIndex).toBe(-1);
			expect(parsed.elapsedMs).toBe(-100);
		});

		it('should handle floating point numbers', () => {
			emitJsonl({ type: 'complete', totalCost: 0.123456789 });

			const output = consoleSpy.mock.calls[0][0];
			const parsed = JSON.parse(output);

			expect(parsed.totalCost).toBe(0.123456789);
		});
	});
});
