import { describe, it, expect } from 'vitest';
import {
	parseProfilingMaxDuration,
	parseProfilingStartChoice,
	profilingMaxDurationMs,
	readProfilingStartOptions,
	resolveProfilingStartDefaults,
} from '../../shared/profilingOptions';

const agents = [
	{ id: 'a1', name: 'Docs' },
	{ id: 'a2', name: '🎼 Maestro' },
	{ id: 'a3', name: 'Maestro Cue' },
];

describe('profiling start options', () => {
	describe('parseProfilingMaxDuration', () => {
		it.each([
			['30s', 30_000],
			['1M', 60_000],
			[' 2m ', 120_000],
			['5m', 300_000],
			['full', null],
		])('reads %s', (input, ms) => {
			const parsed = parseProfilingMaxDuration(input);
			expect('id' in parsed && profilingMaxDurationMs(parsed.id)).toBe(ms);
		});

		it('names the accepted values for anything else', () => {
			expect(parseProfilingMaxDuration('90s')).toEqual({
				error: "Invalid --max value '90s'. Use one of: 30s, 1m, 2m, 5m, full",
			});
		});
	});

	describe('resolveProfilingStartDefaults', () => {
		it('first time: 1m and the agent named Maestro, emoji and case ignored, checked', () => {
			expect(resolveProfilingStartDefaults(agents, null)).toEqual({
				maxDuration: '1m',
				sendTo: true,
				agentId: 'a2',
			});
		});

		it('first time with no Maestro agent: unchecked, nothing picked', () => {
			expect(resolveProfilingStartDefaults([agents[0], agents[2]], null)).toEqual({
				maxDuration: '1m',
				sendTo: false,
				agentId: null,
			});
		});

		it('remembers the last choice while its agent still exists', () => {
			expect(
				resolveProfilingStartDefaults(agents, { maxDuration: '5m', sendTo: true, agentId: 'a1' })
			).toEqual({ maxDuration: '5m', sendTo: true, agentId: 'a1' });
		});

		it('falls back to Maestro when the last target is gone, keeping sending off if it was off', () => {
			expect(
				resolveProfilingStartDefaults(agents, {
					maxDuration: 'full',
					sendTo: false,
					agentId: 'gone',
				})
			).toEqual({ maxDuration: 'full', sendTo: false, agentId: 'a2' });
		});
	});

	it('drops a malformed persisted choice to safe values', () => {
		expect(parseProfilingStartChoice(null)).toBeNull();
		expect(parseProfilingStartChoice({ maxDuration: '9h', sendTo: 'yes', agentId: 4 })).toEqual({
			maxDuration: '1m',
			sendTo: false,
			agentId: null,
		});
	});

	it('reads start options off a wire payload, dropping anything malformed', () => {
		expect(
			readProfilingStartOptions({
				maxDurationMs: 60_000,
				sendTo: { agentId: 'a2', agentName: 'M' },
			})
		).toEqual({ maxDurationMs: 60_000, sendTo: { agentId: 'a2', agentName: 'M' } });
		expect(readProfilingStartOptions({ maxDurationMs: 0, sendTo: { agentName: 'x' } })).toEqual({
			maxDurationMs: null,
			sendTo: null,
		});
		expect(readProfilingStartOptions(undefined)).toEqual({ maxDurationMs: null, sendTo: null });
	});
});
