import { describe, expect, it } from 'vitest';
import {
	classifyTool,
	describeToolRow,
	formatCompactDuration,
	parseBashResult,
	parseEditDiff,
	parseReadOutput,
	parseSearchResult,
	parseTodoResult,
	replacementStartLine,
	summarizeTurnActivity,
	toolStepStatus,
} from '../../../../renderer/components/TerminalOutput/utils/toolPresentation';
import type { LogEntry } from '../../../../renderer/types';

describe('toolPresentation', () => {
	it('classifies common tool archetypes accurately', () => {
		expect(classifyTool('read', { path: 'package.json' })).toBe('read');
		expect(classifyTool('edit', { input: '*** Begin Patch\n[calc.js#7155]\n' })).toBe('edit');
		expect(classifyTool('write', { path: 'a.ts', content: 'x' })).toBe('write');
		expect(classifyTool('bash', { command: 'git status' })).toBe('bash');
		expect(classifyTool('eval', { language: 'js', code: 'print(1)' })).toBe('eval');
		expect(classifyTool('grep', { pattern: 'foo', path: 'src' })).toBe('search');
		expect(classifyTool('todo', { op: 'init', items: ['Step 1'] })).toBe('todo');
	});

	it('strips OMP hashline header, line prefixes, and pagination footer from Read output', () => {
		const raw = [
			'[package.json#961D]',
			'1:{',
			'2:\t"name": "maestro",',
			'3:\t"version": "1.1.4-RC"',
			'4:}',
			'',
			'[Showing lines 1-4 of 605. Use :5- to continue]',
		].join('\n');
		const parsed = parseReadOutput(raw, { path: 'package.json:1-4' });
		expect(parsed).not.toBeNull();
		expect(parsed?.filePath).toBe('package.json');
		expect(parsed?.rangeLabel).toBe('L1-4');
		expect(parsed?.truncationNote).toBe('of 605 lines');
		expect(parsed?.lines).toEqual(['{', '\t"name": "maestro",', '\t"version": "1.1.4-RC"', '}']);
		expect(parsed?.lineNumbers).toEqual([1, 2, 3, 4]);
	});

	it('parses OMP hashline edit patches into structured diff rows with line numbers and counts', () => {
		const patch = [
			'*** Begin Patch',
			'[calc.js#7155]',
			'PUT >7:',
			'+',
			'+export function subtract(a, b) {',
			'+  return a - b;',
			'+}',
			'*** End Patch',
		].join('\n');
		const diff = parseEditDiff({ input: patch });
		expect(diff).not.toBeNull();
		expect(diff?.filePath).toBe('calc.js');
		expect(diff?.added).toBe(4);
		expect(diff?.removed).toBe(0);
		expect(diff?.isVerifiedDiff).toBe(true);
		expect(diff?.rows[0]).toEqual({ kind: 'hunk', text: 'Inserted after line 7' });
		expect(diff?.rows[2]).toEqual({
			kind: 'add',
			newLine: 9,
			text: 'export function subtract(a, b) {',
		});
	});

	it('preserves file boundaries in multi-file apply_patch diffs and formats compact durations via shared engine', () => {
		const multiPatch = [
			'*** Begin Patch',
			'*** Update File: src/a.ts',
			'@@ -1,2 +1,2 @@',
			'-export const a = 1;',
			'+export const a = 2;',
			'*** Update File: src/b.css',
			'@@ -1,1 +1,2 @@',
			' .card {}',
			'+.card:hover { opacity: 1; }',
			'*** End Patch',
		].join('\n');
		const diff = parseEditDiff({ input: multiPatch });
		expect(diff?.files).toHaveLength(2);
		expect(diff?.files[0]).toMatchObject({ filePath: 'src/a.ts', added: 1, removed: 1 });
		expect(diff?.files[1]).toMatchObject({ filePath: 'src/b.css', added: 1, removed: 0 });

		const row = describeToolRow('apply_patch', { input: multiPatch }, undefined, 'completed');
		expect(row.target).toBe('src/a.ts +1 more');
		expect(row.diffCounts).toEqual({ added: 2, removed: 1 });

		expect(formatCompactDuration(500)).toBe('<1s');
		expect(formatCompactDuration(14_000)).toBe('14s');
		expect(formatCompactDuration(72_000)).toBe('1m 12s');
		expect(formatCompactDuration(3_660_000)).toBe('1h 1m');
	});

	it('does not treat --- or +++ lines inside a hunk as file headers', () => {
		const patch = [
			'diff --git a/README.md b/README.md',
			'--- a/README.md',
			'+++ b/README.md',
			'@@ -1,2 +1,2 @@',
			'--- heading',
			'+++ heading',
		].join('\n');
		const diff = parseEditDiff({ input: patch });
		expect(diff?.files).toHaveLength(1);
		expect(diff?.files[0].filePath).toBe('README.md');
		expect(diff?.removed).toBe(1);
		expect(diff?.added).toBe(1);
		expect(diff?.rows.filter((r) => r.kind === 'remove')[0].text).toBe('-- heading');
		expect(diff?.rows.filter((r) => r.kind === 'add')[0].text).toBe('++ heading');
	});

	it('computes a real line diff for old_string/new_string edits', () => {
		const diff = parseEditDiff({
			path: 'src/math.ts',
			old_string: 'const a = 1;\nconst b = 2;\nreturn a + b;',
			new_string: 'const a = 1;\nconst b = 3;\nreturn a + b;',
		});
		expect(diff?.filePath).toBe('src/math.ts');
		expect(diff?.added).toBe(1);
		expect(diff?.removed).toBe(1);
		expect(diff?.rows.map((r) => r.kind)).toEqual(['context', 'remove', 'add', 'context']);
	});

	it('places a replacement by the lines of its file, or not at all', () => {
		const file = 'a\r\nb\r\nmarkSent(id);\r\nb\r\n';
		expect(replacementStartLine('markSent(id);\nb', undefined, file)).toBe(3);
		// Twice in the file: either number could be wrong.
		expect(replacementStartLine('b', undefined, file)).toBeNull();
		expect(replacementStartLine('gone', undefined, file)).toBeNull();
		// The numbered snippet some versions answer with wins over the file, which moves on.
		expect(replacementStartLine('b', 'Updated. Snippet:\n    41\ta\n    42\tb', file)).toBe(42);
		// Two places could be the one that changed, and a deletion leaves none to look for.
		expect(replacementStartLine('b', '    10\tb\n    11\ta\n    12\tb', null)).toBeNull();
		expect(replacementStartLine('', '    10\ta\n    11\t\n    12\tb', null)).toBeNull();
	});

	it('names a failed command, its code and its first line of output', () => {
		const row = describeToolRow(
			'Bash',
			{ command: 'npm run lint', description: 'Lint the change' },
			'Exit code 2\ndeliver.ts:4 error Missing return type',
			'failed'
		);
		expect(row).toMatchObject({
			target: 'npm run lint',
			purpose: 'Lint the change',
			facts: ['exit 2'],
			errorSummary: 'deliver.ts:4 error Missing return type',
		});
	});

	it('extracts exit code from bash output and strips trailing blank lines', () => {
		const res = parseBashResult(
			{ command: 'node -e "process.exit(9)"', timeout: 10 },
			'node: bad option\n\n\n[exit code 9]'
		);
		expect(res.exitCode).toBe(9);
		expect(res.cleanOutput).toBe('node: bad option');
		expect(res.firstErrorLine).toBe('node: bad option');
	});

	it('groups ripgrep file:line:text hits by file', () => {
		const res = parseSearchResult(
			{ pattern: 'subtract', path: 'src' },
			'src/calc.js:9:export function subtract(a, b) {\nsrc/calc.js:10:  return a - b;\nsrc/test.js:3:expect(subtract(5, 2)).toBe(3);'
		);
		expect(res.isEmpty).toBe(false);
		expect(res.totalMatches).toBe(3);
		expect(res.groups).toHaveLength(2);
		expect(res.groups[0].file).toBe('src/calc.js');
		expect(res.groups[0].hits).toHaveLength(2);

		const globRes = parseSearchResult({ pattern: '**/*.js' }, 'src/calc.js\nsrc/index.js');
		expect(globRes.fileList).toEqual(['src/calc.js', 'src/index.js']);

		const ompGrep = parseSearchResult(
			{ pattern: 'export function', path: '.' },
			[
				'# calc.js#6696',
				'*1:export function add(a, b) {',
				'...',
				'*5:export function multiply(a, b) {',
				'...',
				'*9:export function subtract(a, b) {',
			].join('\n')
		);
		expect(ompGrep.totalMatches).toBe(3);
		expect(ompGrep.groups).toHaveLength(1);
		expect(ompGrep.groups[0].file).toBe('calc.js');
		expect(ompGrep.groups[0].hits.map((h) => h.line)).toEqual([1, 5, 9]);

		const searchRow = describeToolRow(
			'grep',
			{ pattern: 'export function', path: '.' },
			'# calc.js#6696\n*1:export function add(a, b) {',
			'completed'
		);
		expect(searchRow.target).toBe('"export function"');
		expect(searchRow.facts).toEqual(['1 match']);
	});

	it('parses OMP todo checklists and keeps turn headlines free of todo noise', () => {
		const output = [
			'Overall: 2/4 done, 2 open.',
			'  Tasks:',
			'    - [X] Read calc.js',
			'    - [X] Edit calc.js',
			'    - [ ] Run git diff --stat (in progress)',
			'    - [ ] Verify behavior',
		].join('\n');
		const parsed = parseTodoResult({ op: 'done', task: 'Edit calc.js' }, output);
		expect(parsed.doneCount).toBe(2);
		expect(parsed.totalCount).toBe(4);
		expect(parsed.items.map((i) => i.status)).toEqual(['done', 'done', 'in_progress', 'pending']);

		const todoRow = describeToolRow(
			'todo',
			{ op: 'done', task: 'Edit calc.js' },
			output,
			'completed'
		);
		expect(todoRow.verb).toBe('Completed');
		expect(todoRow.target).toBe('Edit calc.js');
		expect(todoRow.facts).toEqual(['2/4 done']);

		const evalRow = describeToolRow(
			'eval',
			{
				language: 'js',
				title: 'Run git diff --stat',
				code: "await Promise.all([tool.todo({op:'done'}), tool.bash({command:'git diff --stat'})])",
			},
			'calc.js | 4 ++++',
			'completed'
		);
		expect(evalRow.verb).toBe('Ran');
		expect(evalRow.target).toBe('git diff --stat');
	});

	it('builds human-readable collapsed rows and turn activity summaries', () => {
		const readRow = describeToolRow(
			'read',
			{ path: 'package.json:1-12' },
			'[package.json#961D]\n1:{\n2:}\n[Showing lines 1-2 of 50]',
			'completed'
		);
		expect(readRow.verb).toBe('Read');
		expect(readRow.target).toBe('package.json');
		expect(readRow.facts).toEqual(['L1-2']);

		const failedBash = describeToolRow(
			'bash',
			{ command: 'node -e "process.exit(1)"' },
			'boom\n\n[exit code 1]',
			'failed'
		);
		expect(failedBash.verb).toBe('Command failed');
		expect(failedBash.facts).toEqual(['exit 1']);

		const logs: LogEntry[] = [
			{ id: 'th-1', timestamp: 1000, source: 'thinking', text: '**Planning**' },
			{
				id: 't-1',
				timestamp: 2000,
				source: 'tool',
				text: 'read',
				metadata: { toolState: { status: 'completed', input: { path: 'calc.js' } } },
			},
			{
				id: 't-2',
				timestamp: 4000,
				source: 'tool',
				text: 'edit',
				metadata: {
					toolState: {
						status: 'completed',
						input: {
							input:
								'*** Begin Patch\n[calc.js#7155]\nPUT >7:\n+export const x = 1;\n*** End Patch',
						},
					},
				},
			},
			{
				id: 't-todo',
				timestamp: 5000,
				source: 'tool',
				text: 'todo',
				metadata: {
					toolState: { status: 'completed', input: { op: 'done', task: 'Edit calc.js' } },
				},
			},
			{
				id: 't-3',
				timestamp: 6000,
				source: 'tool',
				text: 'bash',
				metadata: {
					toolState: {
						status: 'failed',
						input: { command: 'npm test' },
						output: 'fail\n[exit code 1]',
					},
				},
			},
		];
		const turn = summarizeTurnActivity(logs, { durationMs: 14_000 });
		expect(turn.label).toBe('Worked for 14s · Read 1 file · Edited calc.js · Ran 1 command');
		expect(turn.facts).toEqual(['1 failed']);
		expect(turn.failedCount).toBe(1);
	});

	it('names what a running turn has changed, and not a change that failed', () => {
		const edit = (id: string, path: string, status: string): LogEntry => ({
			id,
			timestamp: 1000,
			source: 'tool',
			text: 'Edit',
			metadata: { toolState: { status, input: { file_path: path } } },
		});
		const edited = (...logs: LogEntry[]) =>
			summarizeTurnActivity(logs, { isTurnRunning: true }).edited;
		const deliver = edit('1', 'src/webhooks/deliver.ts', 'completed');

		expect(edited(edit('0', 'src/store.ts', 'failed'))).toBeUndefined();
		expect(edited(deliver, { ...deliver, id: '2' })).toBe('edited deliver.ts');
		expect(edited(deliver, edit('3', 'src/store.ts', 'completed'))).toBe('edited 2 files');
	});

	it('counts files, not steps or shortened paths, and only what a script has finished', () => {
		const step = (id: string, text: string, input: unknown, status = 'completed'): LogEntry => ({
			id,
			timestamp: 1000,
			source: 'tool',
			text,
			metadata: { toolState: { status, input } },
		});
		const a = step('1', 'Edit', { file_path: '/repo/a/src/hooks/state.ts' });
		const b = step('2', 'Edit', { file_path: '/repo/b/src/hooks/state.ts' });
		expect(summarizeTurnActivity([a, b]).edited).toBe('edited 2 files');
		expect(summarizeTurnActivity([a, { ...a, id: '3' }]).label).toBe('Edited state.ts');

		const patch = step('4', 'apply_patch', {
			patch:
				'*** Begin Patch\n*** Update File: a.ts\n@@\n+x\n*** Update File: b.ts\n@@\n+y\n*** End Patch',
		});
		expect(summarizeTurnActivity([patch]).edited).toBe('edited 2 files');
		expect(summarizeTurnActivity([patch]).label).toBe('Edited 2 files');

		const script = (status: string) =>
			summarizeTurnActivity([
				step('5', 'eval', { code: "await tool.edit({path: 'a.ts', edits: []})" }, status),
			]).edited;
		expect(script('running')).toBeUndefined();
		expect(script('failed')).toBeUndefined();
		expect(script('completed')).toBe('edited 1 file');
	});

	it('tells an answered question from one that failed', () => {
		const input = {
			questions: [
				{ question: 'Which database?', header: 'Database', options: [{ label: 'SQLite' }] },
			],
		};
		// Claude reports a question answered through Maestro as a refused call.
		const asked = (output: string): LogEntry => ({
			id: 'q',
			timestamp: 1000,
			source: 'tool',
			text: 'AskUserQuestion',
			metadata: { toolState: { status: 'failed', input, output } },
		});
		expect(summarizeTurnActivity([asked('Database: SQLite')]).failedCount).toBe(0);
		expect(toolStepStatus(asked('Database: SQLite'))).toBe('completed');

		// A question nobody answered comes back in the same words, without an answer in them.
		for (const unanswered of [
			'User dismissed the question without answering.',
			'Database: (no answer)',
		]) {
			expect(summarizeTurnActivity([asked(unanswered)]).failedCount).toBe(1);
			expect(describeToolRow('AskUserQuestion', input, unanswered, 'failed').errorSummary).toBe(
				unanswered
			);
		}
		expect(toolStepStatus(asked('Database: (no answer) yet, ask Sam'))).toBe('completed');
	});

	it('says a turn was stopped instead of counting its open call as a failure', () => {
		const turn = summarizeTurnActivity(
			[
				{
					id: 't-1',
					timestamp: 1000,
					source: 'tool',
					text: 'Bash',
					metadata: {
						toolState: { status: 'failed', interrupted: true, input: { command: 'npm test' } },
					},
				},
			],
			{ durationMs: 14_000 }
		);
		expect(turn.label).toBe('Stopped · Ran 1 command');
		expect(turn.facts).toEqual([]);
	});

	it('reads each finished step of a turn once, and a changed step again', () => {
		const reads: string[] = [];
		const step = (id: string, status: 'running' | 'completed'): LogEntry => ({
			id,
			timestamp: 1000,
			source: 'tool',
			text: 'edit',
			metadata: {
				toolState: {
					status,
					get input() {
						reads.push(id);
						return { path: `/p/${id}.ts`, old_string: 'a', new_string: 'b' };
					},
				},
			},
		});
		const first = step('one', 'completed');
		summarizeTurnActivity([first]);
		reads.length = 0;

		const running = summarizeTurnActivity([first, step('two', 'running')]);
		expect(running.runningLabel).toBe('Editing /p/two.ts');
		const done = summarizeTurnActivity([first, step('two', 'completed')]);

		expect(reads).not.toContain('one');
		expect(done.hasRunning).toBe(false);
		expect(done.label).toContain('Edited 2 files');
	});

	it('splits headerless multi-file unified diffs by hunk counts without dropping ---/+++ lines inside hunks', () => {
		const multiFileUnified = [
			'--- a/first.md',
			'+++ b/first.md',
			'@@ -1,2 +1,2 @@',
			'--- old heading',
			'+++ new heading',
			' same',
			'--- a/second.ts',
			'+++ b/second.ts',
			'@@ -1,1 +1,1 @@',
			'-const a = 1;',
			'+const a = 2;',
		].join('\n');

		const parsed = parseEditDiff({ patch: multiFileUnified }, undefined);
		expect(parsed).not.toBeNull();
		expect(parsed!.files).toHaveLength(2);
		expect(parsed!.files[0].filePath).toBe('first.md');
		expect(parsed!.files[0].removed).toBe(1);
		expect(parsed!.files[0].added).toBe(1);
		expect(parsed!.files[1].filePath).toBe('second.ts');
		expect(parsed!.files[1].removed).toBe(1);
		expect(parsed!.files[1].added).toBe(1);
	});

	it('parses Bash exit footers in linear time even with long runs of blank lines', () => {
		const huge = `start\n${'\n'.repeat(16_000)}end`;
		const t0 = performance.now();
		const noFooter = parseBashResult({ command: 'echo test' }, huge);
		const elapsed = performance.now() - t0;
		expect(noFooter.exitCode).toBeUndefined();
		expect(noFooter.cleanOutput).toBe(huge);
		expect(elapsed).toBeLessThan(100);

		const withFooter = parseBashResult(
			{ command: 'npm test' },
			'failed output\n\n\n[exit code 2]\n'
		);
		expect(withFooter.exitCode).toBe(2);
		expect(withFooter.cleanOutput).toBe('failed output');
	});
});
