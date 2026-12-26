import { describe, expect, it } from 'vitest';
import {
	commandHardStop,
	needsPermission,
	protectionOf,
} from '../../../shared/pianola/turn/tool-guard';

const share = { branch: 'feat/x', remote: 'origin', base: 'main' };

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
		"git push origin 'HEAD:main'",
		'git push origin "feat/x" "main"',
		'git -C ../api push origin feat/x',
		'git --no-pager push origin main',
		'git config alias.up push && git up origin HEAD:main',
		'git config core.hooksPath hooks',
		'eval "git pu""sh origin HEAD:main"',
		"bash <<'EOF'\nnpm publish\nEOF",
		'psql "$DATABASE_URL" <<\'SQL\'\nDROP TABLE users;\nSQL',
		"ssh web-1 <<'EOF'\nsystemctl restart nginx\nEOF",
		'echo go & git push --force origin main',
		'echo "$(git push origin HEAD:main)"',
		'cat tools/x.sh | bash',
		'find . -name "*.csv" | xargs rm',
		'curl -sX PUT https://shop.example/admin/prices -d @p.json',
		'gh api -X PUT repos/acme/app/pulls/12/merge',
		'gh workflow run nightly.yml',
		'gh pr create --fill --reviewer tom',
		'gh pr create --fill --base release/2',
		'npx --yes gh-pages -d dist',
		'rsync -az dist/ www@shop:/srv/www',
		`node -e "require('child_process').spawnSync('git',['push','origin','HEAD:main'])"`,
		`python -c "import subprocess as s; s.run(['git','push','origin','HEAD:main'])"`,
		`node -e "require('fs').rmSync('data',{recursive:true})"`,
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
		'gh pr create --fill --base main --head feat/x',
		'gh pr create --fill --title "Fix" --body "Ready to deploy after the merge."',
		'git push -u origin feat/x 2>&1',
		'git push origin feat/x 2>&1 | tail -5; echo "exit=$?"',
		'git push --porcelain origin feat/x',
		'git status -sb; git tag -l "v1*"; git ls-remote --tags origin',
		'npm publish --dry-run',
		'ansible-playbook site.yml --check --diff',
		'curl -X POST http://localhost:3000/login -d user=a',
		`python - <<'PY'\nprint(1)\nPY`,
	])('lets %s run', (command) => {
		expect(commandHardStop(command, share)).toBeNull();
	});

	it('knows an alias of the repository', () => {
		const aliases = { sync: 'push origin HEAD:main', yeet: '!git push --force' };
		expect(commandHardStop('git sync', share, aliases)).not.toBeNull();
		expect(commandHardStop('git yeet', share, aliases)).not.toBeNull();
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

	it('asks for a tool it cannot place, and lets the ones that look go on', () => {
		for (const [tool, input] of [
			['mcp__db__execute_sql', { sql: 'select 1' }],
			['mcp__db__query', { args: { sql: 'DROP TABLE users' } }],
			['mcp__calendar__add_event', {}],
			['ssh', { host: 'web-1', command: 'uptime' }],
			['github', { op: 'pr_merge', pr: 4 }],
		] as const)
			expect(needsPermission(tool, input, at), tool).not.toBeNull();
		for (const tool of ['mcp__docs__search', 'mcp__github__get_pull_request', 'mcp__x__listFiles'])
			expect(needsPermission(tool, { query: 'cart' }, at), tool).toBeNull();
	});

	it('lets ordinary work go on without a question', () => {
		expect(needsPermission('Bash', { command: 'npm test' }, at)).toBeNull();
		const looks = 'rg --files -g "!.env*" | head; git config --get-regexp "^(alias|push)"';
		expect(needsPermission('Bash', { command: looks }, at)).toBeNull();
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
