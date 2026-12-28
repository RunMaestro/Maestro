import { describe, it, expect } from 'vitest';
import {
	OPENCODE_AUTO_APPROVE_CONFIG_CONTENT,
	OPENCODE_READ_ONLY_CONFIG_CONTENT,
	collectOpencodeDenyRules,
	composeOpencodeAutoApproveConfig,
	isOpencodeReadOnlyConfig,
} from '../../shared/opencodePermissions';

describe('opencodePermissions (#2265)', () => {
	const PLAN_AGENT = {
		disable: false,
		permission: { edit: 'deny', bash: 'deny', task: 'deny' },
	};

	it('keeps the exact inline config the OpenCode definition has always sent', () => {
		expect(OPENCODE_AUTO_APPROVE_CONFIG_CONTENT).toBe(
			'{"permission":{"*":"allow","external_directory":"allow","question":"deny"},"tools":{"question":false}}'
		);
	});

	it('adds only the plan agent rules on a read-only turn', () => {
		expect(JSON.parse(OPENCODE_READ_ONLY_CONFIG_CONTENT)).toEqual({
			...JSON.parse(OPENCODE_AUTO_APPROVE_CONFIG_CONTENT),
			agent: { plan: PLAN_AGENT },
		});
	});

	it('recognizes the read-only config, with or without user deny rules', () => {
		const deny = [{ tool: 'read', pattern: '*.env' }];
		expect(isOpencodeReadOnlyConfig(OPENCODE_READ_ONLY_CONFIG_CONTENT)).toBe(true);
		expect(isOpencodeReadOnlyConfig(composeOpencodeAutoApproveConfig(deny, true))).toBe(true);
		expect(isOpencodeReadOnlyConfig(composeOpencodeAutoApproveConfig(deny))).toBe(false);
		expect(isOpencodeReadOnlyConfig(OPENCODE_AUTO_APPROVE_CONFIG_CONTENT)).toBe(false);
		expect(isOpencodeReadOnlyConfig(undefined)).toBe(false);
		expect(isOpencodeReadOnlyConfig('null')).toBe(false);
		expect(isOpencodeReadOnlyConfig('{ // jsonc')).toBe(false);
	});

	describe('collectOpencodeDenyRules', () => {
		it('reads deny rules from the object form and ignores allow and ask', () => {
			expect(
				collectOpencodeDenyRules({
					permission: {
						edit: 'deny',
						bash: { 'rm *': 'deny', 'git *': 'allow', '*': 'ask' },
						external_directory: { '~/Desktop/**': 'deny' },
						webfetch: 'allow',
					},
				})
			).toEqual([
				{ tool: 'edit', pattern: '*' },
				{ tool: 'bash', pattern: 'rm *' },
				{ tool: 'external_directory', pattern: '~/Desktop/**' },
			]);
		});

		it('treats a top-level "deny" as denying every tool', () => {
			expect(collectOpencodeDenyRules({ permission: 'deny' })).toEqual([
				{ tool: '*', pattern: '*' },
			]);
		});

		it('reads deny rules from the list form', () => {
			expect(
				collectOpencodeDenyRules({
					permissions: [
						{ action: 'external_directory', resource: '~/Desktop/**', effect: 'deny' },
						{ action: 'shell', resource: 'rm *', effect: 'deny' },
						{ action: 'edit', effect: 'deny' },
						{ action: 'read', resource: '*.env', effect: 'ask' },
						{ effect: 'deny' },
						'junk',
					],
				})
			).toEqual([
				{ tool: 'external_directory', pattern: '~/Desktop/**' },
				{ tool: 'shell', pattern: 'rm *' },
				{ tool: 'edit', pattern: '*' },
			]);
		});

		it('returns nothing for a config with no permission block or a non-object', () => {
			expect(collectOpencodeDenyRules({ model: 'x' })).toEqual([]);
			expect(collectOpencodeDenyRules(null)).toEqual([]);
			expect(collectOpencodeDenyRules('deny')).toEqual([]);
		});
	});

	describe('composeOpencodeAutoApproveConfig', () => {
		it('returns the default config when there is no deny rule', () => {
			expect(composeOpencodeAutoApproveConfig([])).toBe(OPENCODE_AUTO_APPROVE_CONFIG_CONTENT);
			expect(composeOpencodeAutoApproveConfig([], true)).toBe(OPENCODE_READ_ONLY_CONFIG_CONTENT);
		});

		it('puts every deny rule after the allow it would otherwise lose to', () => {
			const config = JSON.parse(
				composeOpencodeAutoApproveConfig([
					{ tool: 'external_directory', pattern: '~/Desktop/**' },
					{ tool: 'bash', pattern: 'rm *' },
					{ tool: 'edit', pattern: '*' },
				])
			);

			// OpenCode turns this object into an ordered rule list and the last
			// matching rule wins, so order is the contract.
			expect(Object.keys(config.permission)).toEqual([
				'*',
				'external_directory',
				'question',
				'bash',
				'edit',
			]);
			expect(config.permission['*']).toBe('allow');
			expect(Object.entries(config.permission.external_directory)).toEqual([
				['*', 'allow'],
				['~/Desktop/**', 'deny'],
			]);
			expect(config.permission.question).toBe('deny');
			expect(config.permission.bash).toEqual({ 'rm *': 'deny' });
			expect(config.permission.edit).toEqual({ '*': 'deny' });
			expect(config.tools).toEqual({ question: false });
			expect(config.agent).toBeUndefined();
		});

		it('moves a repeated pattern to the end of its tool', () => {
			const config = JSON.parse(
				composeOpencodeAutoApproveConfig([
					{ tool: 'external_directory', pattern: '*' },
					{ tool: 'external_directory', pattern: '/a/**' },
				])
			);
			expect(Object.entries(config.permission.external_directory)).toEqual([
				['*', 'deny'],
				['/a/**', 'deny'],
			]);
		});

		it('repeats a deny on every tool after the per-tool allows (wildcard folder deny)', () => {
			const config = JSON.parse(
				composeOpencodeAutoApproveConfig([{ tool: '*', pattern: '/sensitive/**' }])
			);

			// external_directory's blanket allow is a later key, so the wildcard deny
			// is repeated at the end of it to stay the last match for /sensitive/**.
			expect(Object.entries(config.permission.external_directory)).toEqual([
				['*', 'allow'],
				['/sensitive/**', 'deny'],
			]);
			expect(Object.entries(config.permission['*'])).toEqual([
				['*', 'allow'],
				['/sensitive/**', 'deny'],
			]);
		});
	});
});
