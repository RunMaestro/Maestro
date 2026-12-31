/**
 * Tests for src/main/agents/provider-account-switch.ts
 *
 * Runs against real temp directories, because the behavior under test IS the
 * filesystem: which `.claude.json` the default account is read from, whether a
 * symlinked transcript folder counts as shared, and that a carried transcript
 * lands where `--resume` will look for it.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import path from 'path';

vi.mock('../../../main/utils/logger', () => ({
	logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

vi.mock('electron', () => ({
	app: { getPath: vi.fn().mockReturnValue('/should-be-overridden') },
}));

import {
	carryProviderSession,
	readProviderAccountIdentities,
} from '../../../main/agents/provider-account-switch';
import { setMirrorRootForTest } from '../../../main/storage/starred-transcript-mirror';
import { encodeClaudeProjectPath } from '../../../shared/pathUtils';

let home: string;

function write(file: string, content: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
}

function jwtWithEmail(email: string): string {
	const payload = Buffer.from(JSON.stringify({ email })).toString('base64url');
	return `header.${payload}.signature`;
}

beforeEach(() => {
	home = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-switch-'));
	setMirrorRootForTest(path.join(home, 'mirror'));
});

afterEach(() => {
	setMirrorRootForTest(null);
	fs.rmSync(home, { recursive: true, force: true });
});

describe('readProviderAccountIdentities', () => {
	it('reads the default Claude account from $HOME and the others from their dir', async () => {
		write(
			path.join(home, '.claude.json'),
			JSON.stringify({ oauthAccount: { emailAddress: 'a@x.com' } })
		);
		write(
			path.join(home, '.claude-work', '.claude.json'),
			JSON.stringify({ oauthAccount: { emailAddress: 'b@x.com' } })
		);
		fs.mkdirSync(path.join(home, '.claude-empty'));

		const identities = await readProviderAccountIdentities(
			'claude-code',
			[
				path.join(home, '.claude'),
				path.join(home, '.claude-work'),
				path.join(home, '.claude-empty'),
			],
			home
		);
		expect(identities.map((i) => [i.email, i.signedIn])).toEqual([
			['a@x.com', true],
			['b@x.com', true],
			[undefined, false],
		]);
	});

	it('reads the Codex email out of the id token', async () => {
		write(
			path.join(home, '.codex-work', 'auth.json'),
			JSON.stringify({ tokens: { id_token: jwtWithEmail('c@x.com'), access_token: 'tok' } })
		);
		const [signedIn, signedOut] = await readProviderAccountIdentities(
			'codex',
			[path.join(home, '.codex-work'), path.join(home, '.codex')],
			home
		);
		expect(signedIn).toMatchObject({ email: 'c@x.com', signedIn: true });
		expect(signedOut).toMatchObject({ signedIn: false });
	});

	it('treats a Codex auth file with no access token, or malformed JSON, as signed out', async () => {
		write(
			path.join(home, '.codex-work', 'auth.json'),
			JSON.stringify({ tokens: { id_token: jwtWithEmail('c@x.com') } })
		);
		write(path.join(home, '.codex', 'auth.json'), '{not json');
		const [noToken, malformed] = await readProviderAccountIdentities(
			'codex',
			[path.join(home, '.codex-work'), path.join(home, '.codex')],
			home
		);
		expect(noToken).toMatchObject({ signedIn: false });
		expect(malformed).toMatchObject({ signedIn: false });
	});

	it('treats a Codex auth file holding JSON null as signed out, without rejecting the list', async () => {
		write(path.join(home, '.codex-work', 'auth.json'), 'null');
		write(
			path.join(home, '.codex', 'auth.json'),
			JSON.stringify({ tokens: { access_token: 'tok', id_token: jwtWithEmail('ok@x.com') } })
		);
		const [empty, valid] = await readProviderAccountIdentities(
			'codex',
			[path.join(home, '.codex-work'), path.join(home, '.codex')],
			home
		);
		expect(empty).toMatchObject({ signedIn: false });
		expect(valid).toMatchObject({ signedIn: true, email: 'ok@x.com' });
	});
});

describe('carryProviderSession', () => {
	const cwd = '/Users/me/project';

	it('reports shared when both accounts resolve to one transcript folder', async () => {
		fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
		fs.mkdirSync(path.join(home, '.claude-work'));
		// A junction on Windows, where a plain directory symlink needs admin rights.
		fs.symlinkSync(
			path.join(home, '.claude', 'projects'),
			path.join(home, '.claude-work', 'projects'),
			'junction'
		);

		await expect(
			carryProviderSession({
				toolType: 'claude-code',
				fromAccountKey: path.join(home, '.claude'),
				toAccountKey: path.join(home, '.claude-work'),
				sessionId: 'abc',
				cwd,
			})
		).resolves.toBe('shared');
	});

	it('copies a Claude transcript into the target project folder, once', async () => {
		const relative = path.join(encodeClaudeProjectPath(cwd), 'abc.jsonl');
		write(path.join(home, '.claude', 'projects', relative), '{"line":1}\n');
		const req = {
			toolType: 'claude-code',
			fromAccountKey: path.join(home, '.claude'),
			toAccountKey: path.join(home, '.claude-work'),
			sessionId: 'abc',
			cwd,
		};

		await expect(carryProviderSession(req)).resolves.toBe('copied');
		expect(fs.readFileSync(path.join(home, '.claude-work', 'projects', relative), 'utf8')).toBe(
			'{"line":1}\n'
		);
		await expect(carryProviderSession(req)).resolves.toBe('present');
	});

	it('brings a newer source turn back over an older copy on a switch back', async () => {
		const relative = path.join(encodeClaudeProjectPath(cwd), 'abc.jsonl');
		const work = path.join(home, '.claude-work');
		const main = path.join(home, '.claude');
		write(path.join(main, 'projects', relative), '{"turn":1}\n');
		const back = {
			toolType: 'claude-code',
			fromAccountKey: work,
			toAccountKey: main,
			sessionId: 'abc',
			cwd,
		};
		// Account A holds turn 1; carried to B, then B takes turn 2.
		await carryProviderSession({ ...back, fromAccountKey: main, toAccountKey: work });
		write(path.join(work, 'projects', relative), '{"turn":1}\n{"turn":2}\n');
		const past = new Date(Date.now() - 60_000);
		fs.utimesSync(path.join(main, 'projects', relative), past, past);

		await expect(carryProviderSession(back)).resolves.toBe('copied');
		expect(fs.readFileSync(path.join(main, 'projects', relative), 'utf8')).toBe(
			'{"turn":1}\n{"turn":2}\n'
		);
	});

	it('reports missing when the source has no such transcript', async () => {
		await expect(
			carryProviderSession({
				toolType: 'claude-code',
				fromAccountKey: path.join(home, '.claude'),
				toAccountKey: path.join(home, '.claude-work'),
				sessionId: 'nope',
				cwd,
			})
		).resolves.toBe('missing');
	});

	it('restores an aged-out transcript from the Maestro copy into the target account', async () => {
		write(path.join(home, 'mirror', 'claude-code', 'abc.jsonl'), '{"kept":1}\n');
		const work = path.join(home, '.claude-work');

		await expect(
			carryProviderSession({
				toolType: 'claude-code',
				fromAccountKey: path.join(home, '.claude'),
				toAccountKey: work,
				sessionId: 'abc',
				cwd,
			})
		).resolves.toBe('copied');
		expect(
			fs.readFileSync(
				path.join(work, 'projects', encodeClaudeProjectPath(cwd), 'abc.jsonl'),
				'utf8'
			)
		).toBe('{"kept":1}\n');
	});

	it('fails the switch, not the conversation, when the Maestro copy cannot be restored', async () => {
		write(path.join(home, 'mirror', 'claude-code', 'abc.jsonl'), '{"kept":1}\n');
		const work = path.join(home, '.claude-work');
		// A directory where the copy is staged makes the copy fail on every OS.
		fs.mkdirSync(path.join(work, 'projects', encodeClaudeProjectPath(cwd), 'abc.jsonl.tmp'), {
			recursive: true,
		});

		await expect(
			carryProviderSession({
				toolType: 'claude-code',
				fromAccountKey: path.join(home, '.claude'),
				toAccountKey: work,
				sessionId: 'abc',
				cwd,
			})
		).rejects.toThrow();
	});

	it('reports present when only the target account still has the transcript', async () => {
		const work = path.join(home, '.claude-work');
		write(path.join(work, 'projects', encodeClaudeProjectPath(cwd), 'abc.jsonl'), '{}\n');

		await expect(
			carryProviderSession({
				toolType: 'claude-code',
				fromAccountKey: path.join(home, '.claude'),
				toAccountKey: work,
				sessionId: 'abc',
				cwd,
			})
		).resolves.toBe('present');
	});

	it('finds a Codex rollout by id and keeps its dated path', async () => {
		const relative = path.join('2026', '10', '03', 'rollout-2026-10-03T10-00-00-abc-123.jsonl');
		write(path.join(home, '.codex', 'sessions', relative), '{}\n');

		await expect(
			carryProviderSession({
				toolType: 'codex',
				fromAccountKey: path.join(home, '.codex'),
				toAccountKey: path.join(home, '.codex-work'),
				sessionId: 'abc-123',
				cwd,
			})
		).resolves.toBe('copied');
		expect(fs.existsSync(path.join(home, '.codex-work', 'sessions', relative))).toBe(true);
	});

	it('refuses a provider with no per-account transcripts', async () => {
		await expect(
			carryProviderSession({
				toolType: 'opencode',
				fromAccountKey: 'a',
				toAccountKey: 'b',
				sessionId: 'x',
				cwd,
			})
		).rejects.toThrow(/no per-account transcripts/);
	});

	it('refuses a session id that is not a bare id, so it cannot reach outside the transcript folder', async () => {
		await expect(
			carryProviderSession({
				toolType: 'claude-code',
				fromAccountKey: path.join(home, '.claude'),
				toAccountKey: path.join(home, '.claude-work'),
				sessionId: '../../history',
				cwd,
			})
		).rejects.toThrow(/unsafe session id/);
	});

	it('refuses relative account directories', async () => {
		await expect(
			carryProviderSession({
				toolType: 'claude-code',
				fromAccountKey: 'relative/.claude',
				toAccountKey: path.join(home, '.claude-work'),
				sessionId: 'abc',
				cwd,
			})
		).rejects.toThrow(/absolute paths/);
	});
});
