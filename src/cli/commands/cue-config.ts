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
import { MaestroNotRunningError, withMaestroClient } from '../services/maestro-client';
import { failCommand, resolveAgentOrFail } from '../services/session-command';
import { getSessionById, readSessions } from '../services/storage';
import { resolveCliPath } from '../utils/parse';
import {
	evaluateConfigReadOnlyInMemory,
	reportPolicyErrorAndExit,
	resolvePolicyDataDir,
	shouldUseDesktopPolicyBridge,
	withOfflineCuePolicyService,
} from '../services/cue-policy-cli';

const WS_TIMEOUT_MS = 15_000;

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

function resolveShowTarget(
	target: string | undefined,
	options: CueConfigShowOptions
): { agentId?: string; projectRoot: string } {
	if (options.agent) {
		return resolveAgentProjectRoot(options.agent, options.json);
	}
	if (target) {
		const candidatePath = resolveCliPath(target);
		if (fs.existsSync(candidatePath)) {
			const stat = fs.statSync(candidatePath);
			if (stat.isDirectory()) {
				return { projectRoot: candidatePath };
			}
			const dir = path.dirname(candidatePath);
			return { projectRoot: path.basename(dir) === '.maestro' ? path.dirname(dir) : dir };
		}
		return resolveAgentProjectRoot(target, options.json);
	}
	return { projectRoot: process.cwd() };
}

function resolveValidateTarget(
	target: string | undefined,
	options: CueConfigValidateOptions
): { agentId?: string; projectRoot?: string; filePath?: string } {
	if (options.agent) {
		return resolveAgentProjectRoot(options.agent, options.json);
	}
	if (target) {
		const candidatePath = resolveCliPath(target);
		if (fs.existsSync(candidatePath)) {
			const stat = fs.statSync(candidatePath);
			if (stat.isFile()) {
				const dir = path.dirname(candidatePath);
				const projectRoot = path.basename(dir) === '.maestro' ? path.dirname(dir) : dir;
				return { filePath: candidatePath, projectRoot };
			}
			if (stat.isDirectory()) {
				return { projectRoot: candidatePath };
			}
		}
		// Treat explicit path-like strings that do not exist as missing files rather than agent names.
		if (
			target.includes('/') ||
			target.includes('\\') ||
			target.endsWith('.yaml') ||
			target.endsWith('.yml')
		) {
			failCommand(`Cue config path not found: ${candidatePath}`, options.json);
		}
		return resolveAgentProjectRoot(target, options.json);
	}
	return { projectRoot: process.cwd() };
}

async function callConfigWs<T>(
	action: 'cue_config_show' | 'cue_config_validate',
	payload: Record<string, unknown>
): Promise<T> {
	const response = await withMaestroClient((client) =>
		client.sendCommand<{
			type: string;
			ok: boolean;
			data?: T;
			error?: string;
		}>({ type: action, ...payload }, `${action}_result`, WS_TIMEOUT_MS)
	);
	if (!response.ok) {
		throw new Error(response.error || `Cue config action "${action}" failed`);
	}
	return response.data as T;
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
	const resolved = resolveShowTarget(target, options);

	let data: ConfigShowPayload;
	let via: 'app' | 'offline' = 'offline';
	try {
		if (shouldUseDesktopPolicyBridge({ dataDir: options.dataDir, json: options.json })) {
			try {
				data = await callConfigWs<ConfigShowPayload>('cue_config_show', resolved);
				via = 'app';
			} catch (error) {
				if (!(error instanceof MaestroNotRunningError)) throw error;
				const file = readCueConfigFile(resolved.projectRoot);
				data = {
					projectRoot: resolved.projectRoot,
					configPath: file ? file.filePath : null,
					exists: file !== null,
					raw: file ? file.raw : null,
				};
			}
		} else {
			const file = readCueConfigFile(resolved.projectRoot);
			data = {
				projectRoot: resolved.projectRoot,
				configPath: file ? file.filePath : null,
				exists: file !== null,
				raw: file ? file.raw : null,
			};
		}
	} catch (error) {
		reportPolicyErrorAndExit(error, options);
	}

	if (options.json) {
		console.log(JSON.stringify({ ok: data.exists, via, ...data }, null, 2));
		if (!data.exists) process.exit(ExitCode.GeneralError);
		return;
	}
	if (!data.exists || data.raw === null) {
		console.error(`Error: No .maestro/cue.yaml found in ${data.projectRoot}.`);
		process.exit(ExitCode.GeneralError);
	}
	process.stdout.write(data.raw.endsWith('\n') ? data.raw : `${data.raw}\n`);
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
	const resolved = resolveValidateTarget(target, options);

	let data: ConfigValidatePayload;
	let via: 'app' | 'offline' = 'offline';
	try {
		if (shouldUseDesktopPolicyBridge({ dataDir: options.dataDir, json: options.json })) {
			try {
				data = await callConfigWs<ConfigValidatePayload>('cue_config_validate', resolved);
				via = 'app';
			} catch (error) {
				if (!(error instanceof MaestroNotRunningError)) throw error;
				data = await validateOffline(resolved, options);
			}
		} else {
			data = await validateOffline(resolved, options);
		}
	} catch (error) {
		reportPolicyErrorAndExit(error, options);
	}

	const blockingViolations =
		data.policyEvaluation?.violations.filter((v) => v.outcome !== 'warn') ?? [];
	const warnings = data.policyEvaluation?.violations.filter((v) => v.outcome === 'warn') ?? [];
	const schemaValid = data.schemaValid ?? data.errors.length === 0;

	if (options.json) {
		console.log(
			JSON.stringify(
				{
					ok: data.valid,
					via,
					valid: data.valid,
					schemaValid,
					configPath: data.configPath,
					projectRoot: data.projectRoot,
					errors: data.errors,
					policyEvaluation: data.policyEvaluation,
				},
				null,
				2
			)
		);
		if (!schemaValid) process.exit(ExitCode.GeneralError);
		if (blockingViolations.length > 0) process.exit(ExitCode.PolicyBlocked);
		return;
	}

	if (data.valid) {
		console.log(`Valid Cue config: ${data.configPath ?? data.projectRoot ?? 'inline'}`);
		for (const warn of warnings) {
			console.log(`  warning [${warn.policyId}] Tier ${warn.tier}: ${warn.message}`);
		}
		return;
	}

	if (!schemaValid) {
		console.error(`Invalid Cue config (${data.configPath ?? data.projectRoot ?? 'inline'}):`);
		for (const err of data.errors) {
			console.error(`  - ${err}`);
		}
	}
	if (blockingViolations.length > 0) {
		console.error(`Policy violations (${blockingViolations.length}):`);
		for (const v of blockingViolations) {
			console.error(`  - [${v.policyId}] Tier ${v.tier} (${v.code}): ${v.message}`);
			if (v.safeFix) {
				console.error(`    Safe fix: ${v.safeFix.label}`);
			}
			if (v.remediation?.cliCommand) {
				console.error(`    CLI: ${v.remediation.cliCommand}`);
			}
		}
	}
	process.exit(!schemaValid ? ExitCode.GeneralError : ExitCode.PolicyBlocked);
}
