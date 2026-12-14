/**
 * `maestro-cli cue config show|validate` - inspect and validate an agent's or
 * project's `.maestro/cue.yaml` through the shared config repository, schema
 * validator, and `CuePolicyService.evaluateConfig()`.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import type { CueSettings } from '../../shared/cue/contracts';
import type { CuePolicyEvaluation } from '../../shared/cue/policy-contracts';
import { readCueConfigFile } from '../../main/cue/config/cue-config-repository';
import { validateCueConfig } from '../../main/cue/cue-yaml-loader';
import type { CueSubscriptionPolicyInput } from '../../main/cue/policy/cue-policy-service';
import { ExitCode } from '../exit-codes';
import { applyDataDirOption, requireDataDirOrExit } from '../services/data-dir-option';
import { failCommand, resolveAgentOrFail } from '../services/session-command';
import { getSessionById, readSessions } from '../services/storage';
import { resolveCliPath } from '../utils/parse';
import {
	callCueBridgeOrOffline,
	evaluateConfigReadOnlyInMemory,
	resolvePolicyDataDir,
	runCueAction,
	withOfflineCuePolicyService,
} from '../services/cue-policy-cli';

export interface CueConfigShowOptions {
	agent?: string;
	dataDir?: string;
	json?: boolean;
}

export interface CueConfigValidateOptions {
	agent?: string;
	dataDir?: string;
	json?: boolean;
}

interface ConfigShowPayload {
	projectRoot: string;
	configPath: string | null;
	exists: boolean;
	raw: string | null;
}

interface ConfigValidatePayload {
	valid: boolean;
	schemaValid?: boolean;
	errors: string[];
	policyEvaluation: CuePolicyEvaluation | null;
	configPath: string | null;
	projectRoot: string | null;
}

function resolveAgentProjectRoot(
	agentRef: string,
	json?: boolean
): {
	agentId: string;
	projectRoot: string;
} {
	const agentId = resolveAgentOrFail(agentRef, json);
	const session = getSessionById(agentId) ?? readSessions().find((s) => s.id === agentId);
	const projectRoot = session?.projectRoot || session?.cwd;
	if (!projectRoot) {
		failCommand(`Agent "${agentRef}" has no project root`, json);
	}
	return { agentId, projectRoot };
}

function resolveConfigTarget(
	target: string | undefined,
	options: CueConfigShowOptions,
	opts: { includeFilePath: boolean; rejectMissingPathLike: boolean }
): { agentId?: string; projectRoot: string; filePath?: string } {
	if (options.agent) {
		return resolveAgentProjectRoot(options.agent, options.json);
	}
	if (target) {
		const candidatePath = resolveCliPath(target);
		if (fs.existsSync(candidatePath)) {
			const stat = fs.statSync(candidatePath);
			if (stat.isDirectory()) return { projectRoot: candidatePath };
			if (!opts.rejectMissingPathLike || stat.isFile()) {
				const dir = path.dirname(candidatePath);
				const projectRoot = path.basename(dir) === '.maestro' ? path.dirname(dir) : dir;
				return opts.includeFilePath && stat.isFile()
					? { filePath: candidatePath, projectRoot }
					: { projectRoot };
			}
		}
		if (
			opts.rejectMissingPathLike &&
			(target.includes('/') ||
				target.includes('\\') ||
				target.endsWith('.yaml') ||
				target.endsWith('.yml'))
		) {
			failCommand(`Cue config path not found: ${candidatePath}`, options.json);
		}
		return resolveAgentProjectRoot(target, options.json);
	}
	return { projectRoot: process.cwd() };
}

async function validateOffline(
	target: { projectRoot?: string; filePath?: string },
	options: CueConfigValidateOptions
): Promise<ConfigValidatePayload> {
	let configPath: string | null = target.filePath ?? null;
	const projectRoot: string | null = target.projectRoot ?? null;
	let rawContent: string;

	if (configPath) {
		if (!fs.existsSync(configPath)) {
			throw new Error(`Cue config file not found: ${configPath}`);
		}
		rawContent = fs.readFileSync(configPath, 'utf-8');
	} else if (projectRoot) {
		const file = readCueConfigFile(projectRoot);
		if (!file) {
			throw new Error(`No .maestro/cue.yaml found in ${projectRoot}`);
		}
		configPath = file.filePath;
		rawContent = file.raw;
	} else {
		throw new Error('No Cue config file or project root specified');
	}

	let parsed: unknown;
	try {
		parsed = yaml.load(rawContent);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			valid: false,
			schemaValid: false,
			errors: [`YAML parse error: ${message}`],
			policyEvaluation: null,
			configPath,
			projectRoot,
		};
	}

	const validation = validateCueConfig(parsed);
	const parsedObj =
		parsed && typeof parsed === 'object' && !Array.isArray(parsed)
			? (parsed as {
					settings?: CueSettings;
					subscriptions?: CueSubscriptionPolicyInput[];
				})
			: {};

	const dataDir = resolvePolicyDataDir({
		dataDir: options.dataDir,
		createDataDir: false,
		json: options.json,
	});
	const evalInput = {
		chokePoint: 'config-load' as const,
		actorSurface: 'cli-offline' as const,
		projectRoot: projectRoot ?? undefined,
		yamlText: rawContent,
		config: {
			settings: (parsedObj.settings ?? {}) as Partial<CueSettings> & Record<string, unknown>,
			subscriptions: Array.isArray(parsedObj.subscriptions) ? parsedObj.subscriptions : [],
		},
	};

	const ledgerExists = fs.existsSync(path.join(dataDir, 'policy-receipts'));
	const policyEvaluation = ledgerExists
		? await withOfflineCuePolicyService(
				{ dataDir: options.dataDir, createDataDir: false, json: options.json },
				({ service }) => service.evaluateConfig(evalInput)
			)
		: await evaluateConfigReadOnlyInMemory(evalInput, fs.existsSync(dataDir) ? dataDir : undefined);

	const policyBlocking = policyEvaluation.violations.filter((v) => v.outcome !== 'warn');
	return {
		valid: validation.valid && policyBlocking.length === 0,
		schemaValid: validation.valid,
		errors: validation.errors,
		policyEvaluation,
		configPath,
		projectRoot,
	};
}

/** `maestro-cli cue config show [agent-or-path] [--agent <id>] [--data-dir <path>] [--json]` */
export async function cueConfigShow(
	target: string | undefined,
	options: CueConfigShowOptions
): Promise<void> {
	if (options.dataDir !== undefined) {
		applyDataDirOption(options.dataDir);
		requireDataDirOrExit({ json: options.json });
	}
	const resolved = resolveConfigTarget(target, options, {
		includeFilePath: false,
		rejectMissingPathLike: false,
	});

	await runCueAction(
		options,
		() =>
			callCueBridgeOrOffline<ConfigShowPayload>(
				'cue_config_show',
				resolved,
				() => {
					const file = readCueConfigFile(resolved.projectRoot);
					return {
						projectRoot: resolved.projectRoot,
						configPath: file ? file.filePath : null,
						exists: file !== null,
						raw: file ? file.raw : null,
					};
				},
				{
					dataDir: options.dataDir,
					json: options.json,
					fallbackError: 'Cue config action "cue_config_show" failed',
				}
			),
		{
			json: (data, via) => ({ ok: data.exists, via, ...data }),
			text: (data) => {
				if (!data.exists || data.raw === null) {
					console.error(`Error: No .maestro/cue.yaml found in ${data.projectRoot}.`);
					return;
				}
				process.stdout.write(data.raw.endsWith('\n') ? data.raw : `${data.raw}\n`);
			},
			exitCode: (data) =>
				!data.exists || (!options.json && data.raw === null) ? ExitCode.GeneralError : undefined,
		}
	);
}

/** `maestro-cli cue config validate [path-or-agent] [--agent <id>] [--data-dir <path>] [--json]` */
export async function cueConfigValidate(
	target: string | undefined,
	options: CueConfigValidateOptions
): Promise<void> {
	if (options.dataDir !== undefined) {
		applyDataDirOption(options.dataDir);
		requireDataDirOrExit({ json: options.json });
	}
	const resolved = resolveConfigTarget(target, options, {
		includeFilePath: true,
		rejectMissingPathLike: true,
	});

	await runCueAction(
		options,
		() =>
			callCueBridgeOrOffline<ConfigValidatePayload>(
				'cue_config_validate',
				resolved,
				() => validateOffline(resolved, options),
				{
					dataDir: options.dataDir,
					json: options.json,
					fallbackError: 'Cue config action "cue_config_validate" failed',
				}
			),
		{
			json: (data, via) => ({
				ok: data.valid,
				via,
				valid: data.valid,
				schemaValid: data.schemaValid ?? data.errors.length === 0,
				configPath: data.configPath,
				projectRoot: data.projectRoot,
				errors: data.errors,
				policyEvaluation: data.policyEvaluation,
			}),
			text: (data) => {
				const blockingViolations =
					data.policyEvaluation?.violations.filter((v) => v.outcome !== 'warn') ?? [];
				const warnings =
					data.policyEvaluation?.violations.filter((v) => v.outcome === 'warn') ?? [];
				const schemaValid = data.schemaValid ?? data.errors.length === 0;
				if (data.valid) {
					console.log(`Valid Cue config: ${data.configPath ?? data.projectRoot ?? 'inline'}`);
					for (const warn of warnings) {
						console.log(`  warning [${warn.policyId}] Tier ${warn.tier}: ${warn.message}`);
					}
					return;
				}
				if (!schemaValid) {
					console.error(`Invalid Cue config (${data.configPath ?? data.projectRoot ?? 'inline'}):`);
					for (const err of data.errors) console.error(`  - ${err}`);
				}
				if (blockingViolations.length > 0) {
					console.error(`Policy violations (${blockingViolations.length}):`);
					for (const v of blockingViolations) {
						console.error(`  - [${v.policyId}] Tier ${v.tier} (${v.code}): ${v.message}`);
						if (v.safeFix) console.error(`    Safe fix: ${v.safeFix.label}`);
						if (v.remediation?.cliCommand) console.error(`    CLI: ${v.remediation.cliCommand}`);
					}
				}
			},
			exitCode: (data) => {
				const schemaValid = data.schemaValid ?? data.errors.length === 0;
				const blocking =
					data.policyEvaluation?.violations.filter((v) => v.outcome !== 'warn') ?? [];
				if (!schemaValid) return ExitCode.GeneralError;
				if (blocking.length > 0) return ExitCode.PolicyBlocked;
				return undefined;
			},
		}
	);
}
