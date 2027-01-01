import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	REFUSE_PERMISSION_HOOK_COMMAND,
	withReadOnlyRefusals,
} from '../../maestro-p/read-only-dialogs';

const PLAN = ['--permission-mode', 'plan'];

function settingsOf(args: string[]): any {
	const at = args.indexOf('--settings');
	return JSON.parse(
		at === -1 ? args.find((a) => a.startsWith('--settings='))!.slice(11) : args[at + 1]
	);
}

describe('withReadOnlyRefusals', () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'read-only-dialogs-'));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it.each([[PLAN], [['--permission-mode=plan']]])(
		'adds the hook to a plan-mode turn: %j',
		(args) => {
			const result = withReadOnlyRefusals(args, dir);
			expect(result.slice(0, args.length)).toEqual(args);
			expect(settingsOf(result).hooks.PermissionRequest).toHaveLength(1);
		}
	);

	it.each([
		[[]],
		[['--dangerously-skip-permissions']],
		[['--permission-mode', 'bypassPermissions']],
		[['--permission-mode', 'acceptEdits']],
		[['--append-system-prompt', 'plan']],
	])('leaves a turn that is not read-only alone: %j', (args) => {
		expect(withReadOnlyRefusals(args, dir)).toEqual(args);
	});

	it('refuses every tool except the two that end the turn', () => {
		const [{ matcher }] = settingsOf(withReadOnlyRefusals(PLAN, dir)).hooks.PermissionRequest;
		const matches = (tool: string) => new RegExp(matcher).test(tool);
		expect(['Write', 'Edit', 'WebFetch', 'mcp__files__write'].every(matches)).toBe(true);
		expect(['ExitPlanMode', 'AskUserQuestion'].some(matches)).toBe(false);
	});

	// powershell.exe takes about 3s to start on a Windows CI runner, and now and then
	// 12-17s while the tests beside it run at normal speed. The default limit is 10s.
	it('prints a deny decision that claude can parse', { timeout: 60_000 }, () => {
		const [shell, ...flags] =
			process.platform === 'win32'
				? ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command']
				: ['/bin/sh', '-c'];
		const out = execFileSync(shell, [...flags, REFUSE_PERMISSION_HOOK_COMMAND], {
			encoding: 'utf-8',
		});
		expect(JSON.parse(out).hookSpecificOutput).toMatchObject({
			hookEventName: 'PermissionRequest',
			decision: { behavior: 'deny', message: expect.stringContaining('read-only') },
		});
	});

	const own = {
		apiKeyHelper: 'print-key',
		hooks: { Stop: [{ hooks: [] }], PermissionRequest: [{ matcher: 'Bash', hooks: [] }] },
	};

	it.each([
		['inline JSON', () => ['--settings', JSON.stringify(own)]],
		['the = form', () => [`--settings=${JSON.stringify(own)}`]],
		[
			'a file',
			() => {
				writeFileSync(join(dir, 'own.json'), JSON.stringify(own));
				return ['--settings', 'own.json'];
			},
		],
	])("keeps the caller's own settings from %s", (_label, ownArgs) => {
		const result = withReadOnlyRefusals([...PLAN, ...ownArgs()], dir);
		expect(result.filter((a) => a.startsWith('--settings'))).toHaveLength(1);
		const { apiKeyHelper, hooks } = settingsOf(result);
		expect(apiKeyHelper).toBe('print-key');
		expect(hooks.Stop).toEqual(own.hooks.Stop);
		expect(hooks.PermissionRequest).toEqual([own.hooks.PermissionRequest[0], expect.anything()]);
	});

	it('passes settings it cannot read on to claude unchanged', () => {
		const args = [...PLAN, '--settings', 'missing.json'];
		expect(withReadOnlyRefusals(args, dir)).toEqual(args);
	});
});
