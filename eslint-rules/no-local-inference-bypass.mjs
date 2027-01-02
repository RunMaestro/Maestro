/**
 * ESLint rule: every local model call goes through `runLocalInference()`.
 *
 * `runLocalInference()` (`src/main/local-models/pool/pool-router.ts`) is the one
 * place that decides which of the user's computers runs a local model. A feature
 * reaches it by calling a service: `generateText()`, `embedTexts()`,
 * `classifyText()`, `transcribeSpeech()`, or a task through the task router. Code
 * that opens an engine itself works, and nobody notices that it drains a laptop
 * battery, needs its own download and never runs on the desktop beside it.
 *
 * Three ways around the router are refused:
 * - `engine`: naming a function that runs a model on THIS computer, or building an engine.
 * - `runtime`: importing an inference package.
 * - `server`: a hardcoded Ollama or LM Studio address in the main process. The
 *   user's servers are endpoints, and a service calls those too.
 *
 * `ALLOWED` lists every file that may, what it may use, and why. An entry a file
 * no longer needs is an error (`stale`), so the list shrinks with the debt.
 */

import path from 'node:path';

/** Functions that run a model here, or call a model's server, without the router. */
const ENGINE_FUNCTIONS = new Set([
	'getLocalTextEngine',
	'getOnnxEncoderPool',
	'getSpeechToTextPool',
	'loadLocalRuntime',
	'loadVoiceRuntime',
	'generateTextHere',
	'embedTextsHere',
	'classifyTextHere',
	'transcribeSamplesHere',
	'endpointChat',
	'endpointEmbed',
	'endpointTranscribe',
	'chatWithLocalModelEndpoint',
	'embedWithLocalModelEndpoint',
	'transcribeWithLocalModelEndpoint',
	'modelServerCallTarget',
]);

/** The engines themselves. A type may name one; only its owner builds one. */
const ENGINE_CLASSES = new Set([
	'LocalTextEngine',
	'LlamaTextSession',
	'HostedSpeechToTextEngine',
	'OnnxEncoderPool',
	'OnnxHostSession',
	'SpeechToTextPool',
]);

const RUNTIME_PACKAGE =
	/^(onnxruntime(-\w+)?|node-llama-cpp|@(huggingface|xenova)\/transformers|ollama|sherpa-onnx[\w-]*|(node|nodejs|smart)-whisper|whisper-node)(\/|$)/;

const LOCAL_SERVER = /\b(127\.0\.0\.1|localhost|\[::1\]):(11434|1234)\b/;

const LM = 'src/main/local-models';
const SERVICE = 'A service: it calls runLocalInference() and holds the code that runs here.';
const LIVE_VOICE = 'Live voice: it cannot wait for a network, so it leases an engine here.';
const DEBT = 'DEBT, not a pattern to copy: it predates the router and should move to a service.';

/** File -> what it may use, and why. `uses` holds function names, package names or `server`. */
export const ALLOWED = {
	[`${LM}/text-gen.ts`]: {
		why: SERVICE,
		uses: [
			'getLocalTextEngine',
			'LocalTextEngine',
			'LlamaTextSession',
			'loadLocalRuntime',
			'generateTextHere',
			'endpointChat',
			'chatWithLocalModelEndpoint',
		],
	},
	[`${LM}/embeddings.ts`]: {
		why: SERVICE,
		uses: ['getOnnxEncoderPool', 'embedTextsHere', 'embedWithLocalModelEndpoint'],
	},
	[`${LM}/classifier.ts`]: { why: SERVICE, uses: ['getOnnxEncoderPool', 'classifyTextHere'] },
	[`${LM}/speech-to-text.ts`]: {
		why: SERVICE,
		uses: [
			'getSpeechToTextPool',
			'SpeechToTextPool',
			'loadLocalRuntime',
			'transcribeSamplesHere',
			'transcribeWithLocalModelEndpoint',
		],
	},
	[`${LM}/pool/pool-host.ts`]: {
		why: 'The lender: a job from another computer runs here and is never lent on.',
		uses: [
			'getLocalTextEngine',
			'getOnnxEncoderPool',
			'getSpeechToTextPool',
			'generateTextHere',
			'embedTextsHere',
			'classifyTextHere',
			'transcribeSamplesHere',
		],
	},
	[`${LM}/onnx-encoder.ts`]: {
		why: 'Defines the encoder engine.',
		uses: ['getOnnxEncoderPool', 'OnnxEncoderPool'],
	},
	[`${LM}/runtime/llama-host-entry.ts`]: {
		why: 'The text engine in its own process.',
		uses: ['LlamaTextSession'],
	},
	[`${LM}/runtime/load-runtime.ts`]: { why: 'Defines the loader.', uses: ['loadLocalRuntime'] },
	[`${LM}/runtime/onnx-host.ts`]: {
		why: 'The ONNX engine itself.',
		uses: ['loadLocalRuntime', 'OnnxHostSession'],
	},
	[`${LM}/stt/engines.ts`]: {
		why: 'Builds the engine the speech-to-text pool holds.',
		uses: ['HostedSpeechToTextEngine'],
	},
	[`${LM}/endpoint-client.ts`]: {
		why: 'The client for the servers the user added.',
		uses: ['endpointChat', 'endpointEmbed', 'endpointTranscribe'],
	},
	[`${LM}/endpoint-service.ts`]: {
		why: 'Resolves an endpoint for the services.',
		uses: [
			'endpointChat',
			'endpointEmbed',
			'endpointTranscribe',
			'chatWithLocalModelEndpoint',
			'embedWithLocalModelEndpoint',
			'transcribeWithLocalModelEndpoint',
			'modelServerCallTarget',
		],
	},
	[`${LM}/server/server-endpoint.ts`]: {
		why: 'Defines how the model server is reached.',
		uses: ['modelServerCallTarget'],
	},
	[`${LM}/resource-report.ts`]: {
		why: 'Reads which models are in memory. Runs nothing.',
		uses: ['getLocalTextEngine', 'getOnnxEncoderPool', 'getSpeechToTextPool'],
	},
	'src/main/acappella/providers/local/runtime.ts': {
		why: LIVE_VOICE,
		uses: ['loadLocalRuntime', 'loadVoiceRuntime'],
	},
	'src/main/acappella/providers/local/kokoro-tts.ts': {
		why: LIVE_VOICE,
		uses: ['loadVoiceRuntime'],
	},
	'src/main/acappella/providers/local/chunked-stt.ts': {
		why: LIVE_VOICE,
		uses: ['getSpeechToTextPool', 'loadVoiceRuntime'],
	},
	'src/main/acappella/wake/transcription-wake.ts': {
		why: LIVE_VOICE,
		uses: ['getSpeechToTextPool'],
	},
	'src/main/acappella/providers/local/assigned-brain.ts': {
		why: 'Unloads its model when a session ends. Its turns go through the task router.',
		uses: ['getLocalTextEngine'],
	},
	'src/main/pianola/memory-extractor.ts': { why: DEBT, uses: ['server'] },
	'src/main/pianola/memory-engine.ts': { why: DEBT, uses: ['server'] },
	'src/main/pianola/memory-store.ts': { why: DEBT, uses: ['server'] },
	'src/main/crew/local-inference.ts': { why: DEBT, uses: ['server'] },
};

const INSTEAD =
	'Call generateText(), embedTexts(), classifyText() or transcribeSpeech(), or run a task through the task router (src/main/local-models/). They go through runLocalInference(), which picks the computer. See docs/agent-guides/LOCAL-MODELS.md.';

/** @type {import('eslint').Rule.RuleModule} */
const noLocalInferenceBypass = {
	meta: {
		type: 'problem',
		docs: { description: 'Require every local model call to go through runLocalInference()' },
		schema: [],
		messages: {
			engine: `"{{use}}" runs a model on this computer and skips the Maestro Pool. ${INSTEAD}`,
			runtime: `"{{use}}" is an inference package, so this skips Local Models and the Maestro Pool. ${INSTEAD}`,
			server: `A hardcoded local model server skips Local Models. The user's servers are endpoints. ${INSTEAD}`,
			stale:
				'This file no longer uses "{{use}}". Remove it from ALLOWED in eslint-rules/no-local-inference-bypass.mjs.',
		},
	},
	create(context) {
		const filename = (context.filename ?? context.getFilename()).split(path.sep).join('/');
		const rootIndex = filename.lastIndexOf('/src/');
		const file = rootIndex === -1 ? filename : filename.slice(rootIndex + 1);
		const allowed = new Set(ALLOWED[file]?.uses);
		const seen = new Set();

		/** Reported once per file: the import is the mistake, not each use of it. */
		function check(node, messageId, use) {
			if (seen.has(use)) return;
			seen.add(use);
			if (!allowed.has(use)) context.report({ node, messageId, data: { use } });
		}

		function checkPackage(source) {
			if (typeof source?.value !== 'string') return;
			const match = RUNTIME_PACKAGE.exec(source.value);
			if (match) check(source, 'runtime', match[1]);
		}

		function checkText(node, text) {
			if (file.startsWith('src/main/') && LOCAL_SERVER.test(text)) check(node, 'server', 'server');
		}

		return {
			// By name, so a dynamic import, a namespace and a re-export are all seen.
			Identifier(node) {
				if (ENGINE_FUNCTIONS.has(node.name)) check(node, 'engine', node.name);
			},
			NewExpression(node) {
				const { name } = node.callee;
				if (ENGINE_CLASSES.has(name)) check(node, 'engine', name);
			},
			ImportDeclaration(node) {
				if (node.importKind !== 'type') checkPackage(node.source);
			},
			ExportNamedDeclaration(node) {
				if (node.exportKind !== 'type') checkPackage(node.source);
			},
			ExportAllDeclaration(node) {
				if (node.exportKind !== 'type') checkPackage(node.source);
			},
			ImportExpression(node) {
				checkPackage(node.source);
			},
			CallExpression(node) {
				if (node.callee.type === 'Identifier' && node.callee.name === 'require') {
					checkPackage(node.arguments[0]);
				}
			},
			Literal(node) {
				if (typeof node.value === 'string') checkText(node, node.value);
			},
			TemplateElement(node) {
				checkText(node, node.value.raw);
			},
			'Program:exit'(node) {
				for (const use of allowed) {
					if (!seen.has(use)) context.report({ node, messageId: 'stale', data: { use } });
				}
			},
		};
	},
};

export default { rules: { 'no-local-inference-bypass': noLocalInferenceBypass } };
