import { describe, it, expect } from 'vitest';
import { buildPastedCommand, quotePastedArg } from '../../../main/cue/policy/cue-pasted-arg';

describe('quotePastedArg', () => {
	it('leaves a plain name bare and keeps shell syntax literal on POSIX', () => {
		expect(quotePastedArg('pr-triage', 'darwin')).toBe('pr-triage');
		expect(quotePastedArg('/Users/me/My App', 'darwin')).toBe("'/Users/me/My App'");
		expect(quotePastedArg('x$(touch /tmp/p)`id`', 'linux')).toBe("'x$(touch /tmp/p)`id`'");
		expect(quotePastedArg("it's; id", 'linux')).toBe("'it'\\''s; id'");
	});

	it('refuses what no Windows shell quoting makes literal', () => {
		expect(quotePastedArg('C:\\My App\\', 'win32')).toBe('"C:\\My App\\\\"');
		expect(quotePastedArg('a & b', 'win32')).toBe('"a & b"');
		for (const value of ['$(id)', '`id`', '%PATH%', 'a" & calc', 'a\u201d; calc']) {
			expect(quotePastedArg(value, 'win32')).toBeNull();
		}
	});

	it('offers no command for a value with a line break or a control code', () => {
		for (const value of ['a\nid', 'a\rid', 'a\u001b[201~id']) {
			expect(buildPastedCommand(['waive', { value }], 'darwin')).toBeUndefined();
		}
		expect(buildPastedCommand(['waive', { value: 'a b' }], 'darwin')).toBe("waive 'a b'");
	});
});
