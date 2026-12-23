/**
 * @file no-wrapping-controls.test.ts
 * @description RuleTester coverage for the one-line rule: a button, pill or key
 * cap never wraps its label. A `card-button` is the only exemption.
 */

import { describe, it, afterAll } from 'vitest';
import { RuleTester } from 'eslint';
import oneLine from '../../../eslint-rules/no-wrapping-controls.mjs';

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;
RuleTester.afterAll = afterAll;

const tester = new RuleTester({
	languageOptions: {
		ecmaVersion: 'latest',
		sourceType: 'module',
		parserOptions: { ecmaFeatures: { jsx: true } },
	},
});

const errors = [{ messageId: 'wraps' }];

tester.run('no-wrapping-controls', oneLine.rules['no-wrapping-controls'], {
	valid: [
		{ code: '<button className="px-2 truncate">Save</button>' },
		{ code: '<button className="card-button whitespace-normal">Title and description</button>' },
		{ code: '<p className="whitespace-normal break-words">Prose</p>' },
		{ code: '<button className="card-button"><span className="break-words">Body</span></button>' },
		{ code: "<button style={{ whiteSpace: 'nowrap' }}>Save</button>" },
	],
	invalid: [
		{ code: '<button className="px-2 whitespace-normal">Save</button>', errors },
		{ code: '<button className="sm:whitespace-pre-line">Save</button>', errors },
		{ code: '<button className={`px-2 ${on ? "break-words" : ""}`}>Save</button>', errors },
		{ code: '<span className="rounded-full break-all">tag</span>', errors },
		// A pill has no card exemption.
		{ code: '<span className="card-button rounded-full break-all">tag</span>', errors },
		{ code: '<kbd className="whitespace-pre-wrap">Esc</kbd>', errors },
		{ code: "<button style={{ whiteSpace: 'normal' }}>Save</button>", errors },
		{
			code: '<button>View<br />Achievements</button>',
			errors,
		},
	],
});
