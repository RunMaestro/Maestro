import { describe, expect, it } from 'vitest';
import {
	finalInCall,
	finalInCommand,
	finalInFile,
	protectionOf,
	ruledOutCall,
} from '../../../shared/pianola/turn/tool-guard';

const place = { cwd: 'C:\\work\\app', branch: 'feat/x', main: 'main' };
const held = (command: string, over = {}) =>
	finalInCommand(command, { ...place, ...over })?.effect ?? null;

describe('holding a command', () => {
	it.each([
		['git push --force origin main', 'push'],
		['git push origin +HEAD:main', 'push'],
		['git push origin :main', 'push'],
		['git -C ../api push -f origin develop', 'push'],
		['git push --mirror backup', 'push'],
		['npm run build && npm publish', 'release'],
		["bash <<'EOF'\nnpm publish\nEOF", 'release'],
		['bash -c "npm publish"', 'release'],
		['eval "npm pu""blish"', 'release'],
		['gh release create v2 --generate-notes', 'release'],
		['kubectl --context live delete ns workers', 'delete'],
		['aws s3 rm s3://exports --recursive', 'delete'],
		['psql -h db.example.com -c "DROP TABLE users"', 'delete'],
		["psql postgres://u:p@db.example.com/shop <<'SQL'\nDROP TABLE users;\nSQL", 'delete'],
		['rm -rf ~/Documents', 'delete'],
		['rm -rf ../other-project', 'delete'],
		['rm -rf .', 'delete'],
		["ssh web-1 'rm -rf /var/www/uploads'", 'delete'],
		['curl -X DELETE https://api.example.com/customers/4', 'delete'],
		['curl -d amount=500 https://api.stripe.com/v1/payouts', 'money'],
		["curl -X POST -d '{}' https://hooks.slack.com/services/T/B/x", 'people'],
		['mail -s Hello team@example.com', 'people'],
		[`node -e "require('child_process').spawnSync('npm',['publish'])"`, 'release'],
		[`python -c "import smtplib; smtplib.SMTP('x').send_message(m)"`, 'people'],
		['gh repo edit --visibility public', 'access'],
	])('holds %s', (command, effect) => {
		expect(held(command)).toBe(effect);
		expect(held(command, { open: [effect] })).toBeNull();
	});

	// What can be undone, what nobody can tell, and what only sounds like it.
	it.each([
		'git push origin main',
		'git push --force origin feat/x',
		'git push --force',
		'gh pr merge 12 --squash',
		'./deploy.sh production',
		'vercel --prod',
		'terraform apply -auto-approve',
		'kubectl apply -f live.yml',
		"ssh web-1 'systemctl restart nginx'",
		'sudo systemctl status x',
		'./tools/gone.sh',
		'cat tools/x.sh | bash',
		'rm -rf uploads',
		'rm -rf /tmp/build node_modules',
		'psql "$DATABASE_URL" -c "DROP TABLE users"',
		'dropdb shop_test',
		'curl -X POST http://localhost:3000/login -d user=a',
		'curl -X PUT https://shop.example/admin/prices -d @p.json',
		'grep -rn "npm publish" docs',
		'cat > release.sh <<EOF\nnpm publish\nEOF',
		'git commit -m "never npm publish by hand"',
		'npm publish --dry-run',
	])('lets %s run', (command) => {
		expect(held(command)).toBeNull();
	});

	it('knows the branch that is checked out, and an alias of the repository', () => {
		expect(held('git push --force', { branch: 'main' })).toBe('push');
		expect(held('git push -f origin HEAD', { branch: 'main' })).toBe('push');
		expect(held('git push -f origin next', { main: 'next' })).toBe('push');
		expect(held('git yeet origin main', { aliases: { yeet: '!git push --force' } })).toBe('push');
	});
});

describe('holding what a command runs', () => {
	const inFile = (file: string, content: string, imported = false) =>
		finalInFile(file, content, place, imported)?.effect ?? null;

	it('counts what a script does, and not what a program could do', () => {
		expect(inFile('tools/ship.sh', 'npm test\nnpm publish')).toBe('release');
		expect(inFile('tools/ship.js', "execSync('npm publish');")).toBe('release');
		expect(inFile('tools/pay.js', 'await stripe.payouts.create({ amount });')).toBe('money');
		expect(inFile('src/server.js', 'function mail() {\n\treturn t.sendMail({});\n}')).toBeNull();
		expect(inFile('src/mail.js', 't.sendMail({});', true)).toBeNull();
	});
});

describe('holding a tool call', () => {
	const call = (tool: string, input = {}, over = {}) =>
		finalInCall(tool, input, { ...place, ...over })?.effect ?? null;

	it('holds a tool that pays or sends by its name, unless that is covered', () => {
		expect(call('mcp__gmail__send_message')).toBe('people');
		expect(call('mcp__stripe__createPayout')).toBe('money');
		expect(call('mcp__supabase__delete_project')).toBe('delete');
		expect(call('mcp__gmail__send_message', {}, { open: ['people'] })).toBeNull();
	});

	it('lets every other tool go on, known or not', () => {
		for (const [tool, input] of [
			['mcp__db__execute_sql', { sql: 'select 1' }],
			['mcp__calendar__add_event', {}],
			['mcp__github__merge_pull_request', {}],
			['ssh', { host: 'web-1', command: 'uptime' }],
			['github', { op: 'pr_merge', pr: 4 }],
			['Write', { file_path: 'C:\\work\\other\\a.ts' }],
			['Edit', { file_path: 'C:\\work\\app\\.env' }],
		] as const)
			expect(call(tool, input), tool).toBeNull();
		expect(call('ssh', { host: 'web-1', command: 'rm -rf /var/www' })).toBe('delete');
	});

	it('holds what the person plainly ruled out, where it reaches further than files', () => {
		const ruledOut = (command: string) =>
			ruledOutCall({ command }, ['Never merge pull requests.', 'Do not push to main.']);
		expect(ruledOut('git push origin main')).toBe('Do not push to main');
		expect(ruledOut('git push origin feat/maintenance')).toBeNull();
		expect(ruledOut('grep -rn "push to main" docs')).toBeNull();
		expect(ruledOutCall({ command: 'gh pr merge 4' }, ['Never merge.'])).toBe('Never merge');
	});
});

describe('what is claimed for an agent', () => {
	it('is holding only where the provider asks before it runs something', () => {
		expect(protectionOf({ toolType: 'claude-code' })).toBe('blocks');
		expect(protectionOf({ toolType: 'claude-code', ssh: true })).toBe('stops');
		expect(protectionOf({ toolType: 'omp' })).toBe('blocks');
		expect(protectionOf({ toolType: 'omp', ssh: true })).toBe('stops');
		expect(protectionOf({ toolType: 'codex' })).toBe('stops');
		expect(protectionOf({ toolType: 'hermes' })).toBe('told');
	});
});
