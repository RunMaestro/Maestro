/**
 * The second-account resume of the Harness Rules cycle must not pick a config
 * dir whose login has ended: the Keychain item outlives the login, and the
 * failed turn then reads as a broken dialog rule.
 */
import { describe, expect, it } from 'vitest';
import { splitSignedOut } from '../../../scripts/harness-rules/cli';

const split = (statuses: Record<string, string>) =>
	splitSignedOut(Object.keys(statuses), async (dir) => statuses[dir]);

describe('splitSignedOut', () => {
	it('passes over an ended login and keeps the signed-in dirs in order', async () => {
		expect(
			await split({
				ended: '{"loggedIn":false,"authMethod":"none"}',
				first: '{"loggedIn":true}',
				second: '{"loggedIn":true}',
			})
		).toEqual({ dirs: ['first', 'second'], signedOut: ['ended'] });
	});

	it('keeps a dir whose status cannot be read, so its turn still reports the failure', async () => {
		expect(await split({ silent: '', garbled: 'error: unknown command', bare: 'null' })).toEqual({
			dirs: ['silent', 'garbled', 'bare'],
			signedOut: [],
		});
	});
});
