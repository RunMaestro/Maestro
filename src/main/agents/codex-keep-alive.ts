/**
 * Keep Codex logins alive: once a day, check every Codex login an agent uses or
 * the user turned on for a host in Sign in Everywhere, have Codex renew one that
 * is a week old, and say when one ended.
 *
 * The rules, and why this costs no plan usage and reads no credential, are in
 * `src/shared/codexKeepAlive.ts`. An SSH agent's login is on its host, so Codex
 * runs there. A hosted agent's login is looked after from here too, because its
 * host may be headless or older; two checks of one login do no harm.
 */

import { promises as fs } from 'fs';
import path from 'path';

import {
	CODEX_RENEW_AFTER_MS,
	buildCodexLoginAgeScript,
	codexKeepAliveEnabled,
	isCodexLoginEnded,
	readCodexLoginAges,
	type CodexLoginFile,
} from '../../shared/codexKeepAlive';
import { resolveAgentBinary } from '../../shared/maestro-lib/launch/agent-binary';
import { buildRemoteScriptArgs } from '../../shared/maestro-lib/client/remote-discovery';
import {
	effectiveAgentCustomEnvVars,
	getProviderProfileConfig,
} from '../../shared/providerProfiles';
import { sshRemoteLabel } from '../../shared/sshConnection';
import type { SessionInfo, SshRemoteConfig } from '../../shared/types';
import { getSignInTargets } from '../host-sign-in';
import { buildChildProcessEnv } from '../process-manager/utils/envBuilder';
import {
	getAgentConfigsStore,
	getLiveSessions,
	getSettingsStore,
	getSshRemoteById,
} from '../stores/getters';
import { resolveSshPath } from '../utils/cliDetection';
import { mapWithConcurrency } from '../utils/concurrency';
import { logger } from '../utils/logger';
import { execSshCommand } from '../utils/ssh-command-builder';
import type { AgentDetector } from './detector';
import { queryCodexAppServer } from './codex-app-server-query';
import { readAgentLevelEnvVars, resolveLiveAgentAccountDir } from './provider-account-dirs';

const LOG_CONTEXT = 'CodexKeepAlive';

/** Startup settles first. */
const FIRST_CHECK_DELAY_MS = 3 * 60 * 1000;
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Hosts dialed at once. The accounts of one host go one after another. */
const MAX_PARALLEL_HOSTS = 4;
const AGE_CHECK_TIMEOUT_MS = 30_000;
/** A renewal is a round trip to OpenAI, from a host that may be slow. */
const RENEW_TIMEOUT_MS = 30_000;

export interface CodexKeepAliveDeps {
	agentDetector: Pick<AgentDetector, 'getAgent'>;
	/** Raise a toast in every window (the `remote:notifyToast` channel). */
	notifyToast: (toast: {
		title: string;
		message: string;
		color: 'orange';
		dismissible: boolean;
		clickAction?: { kind: 'jump-session'; sessionId: string };
	}) => void;
}

/** One Codex account to look after. */
interface CodexLogin {
	/** An agent that uses it, whose launch settings Codex runs with. */
	agent?: SessionInfo;
	remote?: SshRemoteConfig;
	/** The account's directory where Codex runs, as set. `undefined` is an SSH host's default. */
	accountDir?: string;
}

export type CodexLoginOutcome = 'renewed' | 'alive' | 'ended' | 'not-renewable' | 'failed';

/** The accounts to look after, each once. */
async function listLogins(): Promise<CodexLogin[]> {
	const logins = new Map<string, CodexLogin>();
	const add = (login: CodexLogin): void => {
		const key = JSON.stringify([login.remote?.id ?? null, login.accountDir ?? null]);
		if (!logins.has(key)) logins.set(key, login);
	};
	for (const agent of getLiveSessions() as unknown as SessionInfo[]) {
		if (!codexKeepAliveEnabled(agent)) continue;
		const ssh = agent.sessionSshRemoteConfig;
		let remote: SshRemoteConfig | undefined;
		if (ssh?.enabled) {
			remote = ssh.remoteId ? getSshRemoteById(ssh.remoteId) : undefined;
			// Never fall back to this machine's login for an agent that runs elsewhere.
			if (!remote || remote.enabled === false) continue;
		} else if (agent.liftedTo) {
			continue;
		}
		const accountDir =
			resolveLiveAgentAccountDir({
				toolType: agent.toolType,
				customEnvVars: agent.customEnvVars,
				sshRemote: !!remote,
			}) ??
			(remote?.remoteEnv?.CODEX_HOME?.trim() || undefined);
		add({ agent, remote, accountDir });
	}
	const defaultAccount = getProviderProfileConfig('codex')?.defaultSubdir;
	for (const { toolType, account, remoteId } of await getSignInTargets()) {
		const remote = toolType === 'codex' ? getSshRemoteById(remoteId) : undefined;
		if (!remote || remote.enabled === false) continue;
		add({ remote, accountDir: account === defaultAccount ? undefined : `~/${account}` });
	}
	return [...logins.values()];
}

async function localLoginFile(accountDir: string): Promise<CodexLoginFile | undefined> {
	try {
		const file = await fs.realpath(path.join(accountDir, 'auth.json'));
		return { dir: accountDir, path: file, ageMs: Date.now() - (await fs.stat(file)).mtimeMs };
	} catch (error) {
		// No file: signed out, or the login is in a keyring.
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw error;
	}
}

/** The login file of each account on one host, by position in `logins`. */
async function loginFiles(
	remote: SshRemoteConfig | undefined,
	logins: CodexLogin[]
): Promise<Map<number, CodexLoginFile>> {
	if (!remote) {
		const files = new Map<number, CodexLoginFile>();
		for (const [index, login] of logins.entries()) {
			const file = login.accountDir && (await localLoginFile(login.accountDir));
			if (file) files.set(index, file);
		}
		return files;
	}
	const script = buildCodexLoginAgeScript(logins.map((login) => login.accountDir));
	const result = await execSshCommand(
		remote,
		{ command: await resolveSshPath(), args: buildRemoteScriptArgs(remote, script) },
		{ timeout: AGE_CHECK_TIMEOUT_MS }
	);
	if (result.exitCode !== 0) {
		throw new Error(`${sshRemoteLabel(remote)} did not answer (exit code ${result.exitCode})`);
	}
	return readCodexLoginAges(result.stdout);
}

interface AccountReadResult {
	account?: { type?: string } | null;
}

export class CodexKeepAlive {
	private firstTimer: ReturnType<typeof setTimeout> | null = null;
	private interval: ReturnType<typeof setInterval> | null = null;
	private running: Promise<void> | null = null;
	/** Logins already reported as ended, so each is reported once. */
	private readonly reported = new Set<string>();

	constructor(private readonly deps: CodexKeepAliveDeps) {}

	/** Arm the first check and the daily one. Idempotent. */
	start(): void {
		if (this.interval) return;
		this.firstTimer = setTimeout(() => void this.check(), FIRST_CHECK_DELAY_MS);
		this.interval = setInterval(() => void this.check(), CHECK_INTERVAL_MS);
		this.firstTimer.unref?.();
		this.interval.unref?.();
	}

	stop(): void {
		if (this.firstTimer) clearTimeout(this.firstTimer);
		if (this.interval) clearInterval(this.interval);
		this.firstTimer = null;
		this.interval = null;
	}

	/** Look after every login now. Concurrent calls share one run. Never throws. */
	check(): Promise<void> {
		this.running ??= this.checkAll()
			.catch((error: unknown) => {
				logger.warn(`Could not list Codex logins: ${String(error)}`, LOG_CONTEXT);
			})
			.finally(() => {
				this.running = null;
			});
		return this.running;
	}

	private async checkAll(): Promise<void> {
		const hosts = new Map<string | undefined, CodexLogin[]>();
		for (const login of await listLogins()) {
			const own = hosts.get(login.remote?.id);
			if (own) own.push(login);
			else hosts.set(login.remote?.id, [login]);
		}
		await mapWithConcurrency([...hosts.values()], MAX_PARALLEL_HOSTS, (logins) =>
			this.checkHost(logins).catch((error: unknown) => {
				logger.warn(`Could not check Codex logins: ${String(error)}`, LOG_CONTEXT);
			})
		);
	}

	private async checkHost(logins: CodexLogin[]): Promise<void> {
		const { remote } = logins[0];
		const files = await loginFiles(remote, logins);
		const seen = new Set<string>();
		for (const [index, login] of logins.entries()) {
			const file = files.get(index);
			// Two directories may link to one login, and a renewal replaces it for both.
			if (!file || seen.has(file.path)) continue;
			seen.add(file.path);
			const outcome = await this.checkLogin(login, file);
			this.report(login, file, outcome);
		}
	}

	private async checkLogin(login: CodexLogin, file: CodexLoginFile): Promise<CodexLoginOutcome> {
		const refreshToken = file.ageMs >= CODEX_RENEW_AFTER_MS;
		try {
			const { account } = await this.readAccount(login, file, refreshToken);
			if (account?.type !== 'chatgpt') return 'not-renewable';
			return refreshToken ? 'renewed' : 'alive';
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (isCodexLoginEnded(message)) return 'ended';
			logger.info(`Codex did not check ${file.path}: ${message}`, LOG_CONTEXT);
			return 'failed';
		}
	}

	private async readAccount(
		login: CodexLogin,
		file: CodexLoginFile,
		refreshToken: boolean
	): Promise<AccountReadResult> {
		const { agent, remote, accountDir } = login;
		const providerConfig = getAgentConfigsStore().get('configs', {}).codex;
		const binary = await resolveAgentBinary({
			sessionCustomPath: agent?.customPath,
			providerCustomPath: providerConfig?.customPath,
			sshEnabled: !!remote,
			getDetectedPath: async () => {
				const detected = await this.deps.agentDetector.getAgent('codex');
				return detected?.available ? detected.path || detected.command : undefined;
			},
		});
		const agentEnv = {
			...effectiveAgentCustomEnvVars(agent?.customEnvVars, readAgentLevelEnvVars('codex')),
			...(accountDir ? { CODEX_HOME: file.dir } : {}),
		};
		return queryCodexAppServer(
			{
				command: binary ?? 'codex',
				env: remote
					? process.env
					: buildChildProcessEnv(agentEnv, false, getSettingsStore().get('shellEnvVars', {})),
				...(remote ? { remote: { config: remote, env: agentEnv } } : {}),
				label: 'codex-keep-alive',
			},
			(rpc) =>
				rpc.request<AccountReadResult>(
					'account/read',
					{ refreshToken },
					{ timeoutMs: RENEW_TIMEOUT_MS }
				)
		);
	}

	private report(login: CodexLogin, file: CodexLoginFile, outcome: CodexLoginOutcome): void {
		const { agent, remote } = login;
		const key = JSON.stringify([remote?.id ?? null, file.path]);
		const where = remote ? sshRemoteLabel(remote) : 'this computer';
		const account = path.posix.basename(path.posix.dirname(file.path.replace(/\\/g, '/')));
		if (outcome !== 'ended') {
			if (outcome === 'renewed' || outcome === 'alive') this.reported.delete(key);
			logger.info(`Codex login ${account} on ${where}: ${outcome}`, LOG_CONTEXT);
			return;
		}
		logger.warn(`Codex login ${account} on ${where} has ended`, LOG_CONTEXT);
		if (this.reported.has(key)) return;
		this.reported.add(key);
		this.deps.notifyToast({
			title: 'A Codex login has ended',
			message: `${account} on ${where} needs a new sign-in.${agent ? ` ${agent.name} uses it.` : ''}`,
			color: 'orange',
			dismissible: true,
			...(agent ? { clickAction: { kind: 'jump-session' as const, sessionId: agent.id } } : {}),
		});
	}
}
