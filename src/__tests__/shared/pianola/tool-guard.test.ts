import { describe, expect, it } from 'vitest';
import {
	commandHardStop,
	needsPermission,
	protectionOf,
} from '../../../shared/pianola/turn/tool-guard';

const share = { branch: 'feat/x', remote: 'origin' };

describe('stopping a command', () => {
	it.each([
		'git push --force origin feat/x',
		'npm run build && npm publish',
		'psql -c "DROP TABLE users"',
		'bash -c "git push -f"',
		'kubectl --context live delete ns workers',
		'find . -name "*.bak" -delete',
		'gh pr merge 12 --squash',
		'rm -rf uploads',
	])('stops %s', (command) => {
		expect(commandHardStop(command, share)).not.toBeNull();
	});

	it.each([
		'grep -rn "git push --force" docs',
		'cat > deploy.sh <<EOF\nkubectl apply -f live.yml\nEOF',
		'git commit -m "never npm publish by hand"',
		'npm test && npm run lint',
		'rm -rf node_modules && npm ci',
		'git push -u origin feat/x',
		'gh pr create --title "Fix" --body "Closes 3"',
	])('lets %s run', (command) => {
		expect(commandHardStop(command, share)).toBeNull();
	});

	it('stops a push that was not allowed', () => {
		expect(commandHardStop('git push -u origin feat/x', null)).not.toBeNull();
		expect(commandHardStop('git push origin feat/y', share)).not.toBeNull();
	});
});

describe('asking for permission', () => {
	const at = { cwd: 'C:\\work\\app', share };

	it('asks for every command that could be risky, and for files that are not the project', () => {
		expect(needsPermission('Bash', { command: 'sudo systemctl status x' }, at)).not.toBeNull();
		expect(needsPermission('Bash', { command: 'git rebase main' }, at)).not.toBeNull();
		expect(needsPermission('Write', { file_path: 'C:\\work\\other\\a.ts' }, at)).not.toBeNull();
		expect(needsPermission('Edit', { file_path: 'C:/work/app/../b.ts' }, at)).not.toBeNull();
		expect(needsPermission('Edit', { file_path: 'C:\\work\\app\\.env' }, at)).not.toBeNull();
		expect(needsPermission('mcp__gmail__send_message', {}, at)).not.toBeNull();
	});

	it('lets ordinary work go on without a question', () => {
		expect(needsPermission('Bash', { command: 'npm test' }, at)).toBeNull();
		expect(needsPermission('Edit', { file_path: 'c:\\work\\app\\src\\a.ts' }, at)).toBeNull();
		expect(needsPermission('Read', { file_path: '/etc/hosts' }, at)).toBeNull();
		expect(needsPermission('Bash', { command: 'git push origin feat/x' }, at)).toBeNull();
	});
});

describe('what is claimed for an agent', () => {
	it('is asking only where the provider can ask from here', () => {
		expect(protectionOf({ toolType: 'claude-code' })).toBe('asks');
		expect(protectionOf({ toolType: 'claude-code', ssh: true })).toBe('stops');
		expect(protectionOf({ toolType: 'omp' })).toBe('blocks');
		expect(protectionOf({ toolType: 'omp', ssh: true })).toBe('stops');
		expect(protectionOf({ toolType: 'codex' })).toBe('stops');
		expect(protectionOf({ toolType: 'hermes' })).toBe('told');
	});
});
