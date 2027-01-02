/**
 * The build log session the opt-in token proxy suites share: one noisy log and
 * the turns that read it twice.
 */

export const BUILD_LOG_TURNS = [
	'Run exactly `cat build.log` with the Bash tool (no pipe, no other command), then tell me in one sentence which module failed to build.',
	'Run exactly `cat build.log` again with the Bash tool (no pipe, no other command), then tell me in one sentence which file and line the TypeScript error is on.',
	'Reply with the single word: ok',
	'Reply with the single word: done',
];

/**
 * A build log the `logs` compressor has something to do with: repeated lines
 * and a repeated stack block, about 24 KB. Fixed text, so every mode and every
 * run reads the same bytes.
 */
export function buildLog(): string {
	const lines: string[] = ['$ npm run build', '> app@1.0.0 build', '> tsc -p tsconfig.json', ''];
	const stack = [
		'    at compile (/work/app/node_modules/typescript/lib/tsc.js:118204:21)',
		'    at emitFiles (/work/app/node_modules/typescript/lib/tsc.js:109432:9)',
		'    at Object.executeCommandLine (/work/app/node_modules/typescript/lib/tsc.js:122008:5)',
	];
	for (let i = 0; i < 40; i++) {
		lines.push(`[build] compiling module core/util-${i % 4}.ts`);
		lines.push('[build] warning: retrying after transient cache miss (attempt 1 of 3)');
		lines.push('[build] warning: retrying after transient cache miss (attempt 1 of 3)');
		lines.push(
			'[build] warning: retrying after transient cache miss (attempt 1 of 3)',
			...stack,
			''
		);
	}
	lines.push(
		"src/billing/invoice.ts(212,17): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.",
		'[build] module billing failed to build',
		...stack,
		'npm ERR! code ELIFECYCLE',
		'npm ERR! errno 2'
	);
	return `${lines.join('\n')}\n`;
}
