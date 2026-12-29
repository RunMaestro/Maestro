/**
 * @file no-local-inference-bypass.test.ts
 * @description RuleTester coverage for `no-local-inference-bypass`: a feature
 * cannot run a local model except through `runLocalInference()`.
 */

import { describe, it, afterAll } from 'vitest';
import { RuleTester } from 'eslint';
import tseslint from 'typescript-eslint';
import localInference from '../../../eslint-rules/no-local-inference-bypass.mjs';

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;
RuleTester.afterAll = afterAll;

const tester = new RuleTester({
	languageOptions: { parser: tseslint.parser, ecmaVersion: 'latest', sourceType: 'module' },
});

const FEATURE = '/repo/src/main/feature.ts';
const LENDER_REPORT = '/repo/src/main/local-models/resource-report.ts';
const bypass = (messageId: string, code: string, filename = FEATURE) => ({
	filename,
	code,
	errors: [{ messageId }],
});

tester.run('no-local-inference-bypass', localInference.rules['no-local-inference-bypass'], {
	valid: [
		{
			filename: FEATURE,
			code: "import { generateText } from './local-models/text-gen'; await generateText({});",
		},
		{
			// A type opens nothing.
			filename: FEATURE,
			code: "import type { Pipeline } from '@huggingface/transformers'; let e: LocalTextEngine;",
		},
		// The tokenizer package counts tokens. It runs no model.
		{ filename: FEATURE, code: "import { Tokenizer } from '@huggingface/tokenizers';" },
		// A default the user can change, on a settings screen.
		{ filename: '/repo/src/renderer/a.tsx', code: "const hint = 'http://127.0.0.1:11434';" },
		{
			filename: LENDER_REPORT,
			code: 'getLocalTextEngine(); getOnnxEncoderPool(); getSpeechToTextPool();',
		},
	],
	invalid: [
		bypass('engine', "import { getLocalTextEngine } from './local-models/text-gen';"),
		bypass('engine', "const { embedTextsHere: run } = await import('./local-models/embeddings');"),
		bypass('engine', 'textGen.generateTextHere({});'),
		bypass('engine', "export { classifyTextHere } from './local-models/classifier';"),
		bypass('engine', 'const engine = new LocalTextEngine();'),
		// A new file beside the services is a feature like any other.
		bypass('engine', 'getOnnxEncoderPool();', '/repo/src/main/local-models/new-feature.ts'),
		bypass('runtime', "import * as ort from 'onnxruntime-node';"),
		bypass('runtime', "const m = await import('@huggingface/transformers');"),
		bypass('runtime', "const m = require('node-llama-cpp');"),
		bypass('server', "await fetch('http://localhost:11434/api/chat');"),
		bypass('server', 'await fetch(`http://127.0.0.1:1234/v1/${route}`);'),
		// An exception covers what it names, and must still be needed.
		{
			filename: LENDER_REPORT,
			code: 'getLocalTextEngine(); getOnnxEncoderPool(); getSpeechToTextPool(); generateTextHere();',
			errors: [{ messageId: 'engine' }],
		},
		bypass('stale', 'getLocalTextEngine(); getOnnxEncoderPool();', LENDER_REPORT),
	],
});
