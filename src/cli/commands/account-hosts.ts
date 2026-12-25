// Sign in Everywhere from the CLI: which provider accounts are signed in on
// which SSH hosts (`account hosts`), which pairs Maestro may check (`host-add`,
// `host-remove`), and starting the logins (`sign-in`). A login needs a person
// at the browser, so `sign-in` opens the window on the user's screen.

import { sendSimpleCommand, failCommand, type SimpleResult } from '../services/session-command';
import { resolveSshRemoteId } from '../services/storage';
import { formatSuccess } from '../output/formatter';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import {
	HOST_SIGN_IN_CHECK_TIMEOUT_MS,
	HOST_SIGN_IN_COMMAND,
	HOST_SIGN_IN_LABELS,
	HOST_SIGN_IN_RESULT,
	SIGN_IN_PROVIDERS,
	isSignInAccountName,
	isSignInProvider,
	signInTargetKey,
	type HostSignInCommandRequest,
	type SignInReport,
	type SignInTarget,
} from '../../shared/hostSignIn';

/** Every host in turn, at worst, plus the bridge's own overhead. */
const CHECK_REPLY_TIMEOUT_MS = HOST_SIGN_IN_CHECK_TIMEOUT_MS * 4 + 5_000;

type HostSignInResponse = SimpleResult & Partial<SignInReport>;

export interface AccountHostsOptions {
	check?: boolean;
	json?: boolean;
}

export interface AccountHostOptions {
	provider: string;
	account: string;
	host: string;
	json?: boolean;
}

async function send(
	type: string,
	payload: Record<string, unknown>,
	resultType: string,
	json?: boolean,
	timeoutMs?: number
): Promise<HostSignInResponse> {
	try {
		const result = (await sendSimpleCommand(
			{ type, ...payload },
			resultType,
			timeoutMs
		)) as HostSignInResponse;
		if (!result.success) failCommand(result.error || 'Host sign-in command failed', json);
		return result;
	} catch (error) {
		return failCommand(error instanceof Error ? error.message : String(error), json);
	}
}

function sendHostSignIn(request: HostSignInCommandRequest, json?: boolean) {
	return send(
		HOST_SIGN_IN_COMMAND,
		{ ...request },
		HOST_SIGN_IN_RESULT,
		json,
		request.action === 'check' ? CHECK_REPLY_TIMEOUT_MS : undefined
	);
}

/** `maestro-cli account hosts [--check]` */
export async function accountHosts(options: AccountHostsOptions): Promise<void> {
	const result = await sendHostSignIn({ action: options.check ? 'check' : 'status' }, options.json);
	const { accounts = [], hosts = [], targets = [], statuses = [] } = result;
	if (options.json) {
		console.log(
			JSON.stringify(
				{ success: true, accounts, hosts, targets, ...(options.check ? { statuses } : {}) },
				null,
				2
			)
		);
		return;
	}
	if (targets.length === 0) {
		console.log('No account is turned on for any host. Turn one on with `account host-add`.');
		return;
	}
	const statusByKey = new Map(statuses.map((status) => [signInTargetKey(status), status]));
	for (const host of hosts) {
		const own = targets.filter((target) => target.remoteId === host.remoteId);
		if (own.length === 0) continue;
		console.log(host.name);
		for (const target of own) {
			const status = statusByKey.get(signInTargetKey(target));
			const words = status
				? [
						HOST_SIGN_IN_LABELS[status.state],
						status.email,
						status.expiresAt && `until ${status.expiresAt.slice(0, 10)}`,
						status.detail,
					]
				: ['not checked'];
			console.log(
				`  ${target.account}  ${getAgentDisplayName(target.toolType)}  ${words.filter(Boolean).join('  ')}`
			);
		}
	}
}

function resolveTarget(options: AccountHostOptions): SignInTarget {
	const { provider, account } = options;
	if (!isSignInProvider(provider)) {
		return failCommand(`--provider must be ${SIGN_IN_PROVIDERS.join(' or ')}`, options.json);
	}
	if (!isSignInAccountName(provider, account)) {
		return failCommand(
			`--account must be an account directory name of ${provider} (see \`account hosts --json\`)`,
			options.json
		);
	}
	try {
		return { toolType: provider, account, remoteId: resolveSshRemoteId(options.host) };
	} catch (error) {
		return failCommand(error instanceof Error ? error.message : String(error), options.json);
	}
}

async function setHost(options: AccountHostOptions, included: boolean): Promise<void> {
	const target = resolveTarget(options);
	const result = await sendHostSignIn(
		{ action: included ? 'include' : 'exclude', target },
		options.json
	);
	if (options.json) {
		console.log(
			JSON.stringify({ success: true, target, included, targets: result.targets ?? [] }, null, 2)
		);
		return;
	}
	console.log(
		formatSuccess(`${target.account} is ${included ? 'on' : 'off'} for ${options.host}.`)
	);
}

/** `maestro-cli account host-add --provider <id> --account <dir> --host <remote>` */
export async function accountHostAdd(options: AccountHostOptions): Promise<void> {
	await setHost(options, true);
}

/** `maestro-cli account host-remove ...`: stops the checks. The login on the host stays. */
export async function accountHostRemove(options: AccountHostOptions): Promise<void> {
	await setHost(options, false);
}

/** `maestro-cli account sign-in`: open the window and start every login that is due. */
export async function accountSignIn(options: { json?: boolean }): Promise<void> {
	await send(
		'open_modal',
		{ surface: 'sign-in-everywhere', params: { start: 'true' } },
		'open_modal_result',
		options.json
	);
	if (options.json) {
		console.log(JSON.stringify({ success: true }));
		return;
	}
	console.log(
		formatSuccess('Sign in Everywhere is open in Maestro. Approve each login in the browser.')
	);
}
