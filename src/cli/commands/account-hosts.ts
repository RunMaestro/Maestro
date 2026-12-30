// Sign in Everywhere from the CLI: which provider accounts are signed in on
// which SSH hosts (`account hosts`, `--find` for logins not turned on yet), which pairs Maestro may check (`host-add`,
// `host-remove`), and starting the logins (`sign-in`). A login needs a person
// at the browser, so `sign-in` opens the window on the user's screen.

import { sendSimpleCommand, failCommand, type SimpleResult } from '../services/session-command';
import { resolveSshRemoteId } from '../services/storage';
import { formatSuccess } from '../output/formatter';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import { formatNameList } from '../../shared/formatters';
import {
	HOST_SIGN_IN_CHECK_TIMEOUT_MS,
	HOST_SIGN_IN_COMMAND,
	HOST_SIGN_IN_LABELS,
	HOST_SIGN_IN_LIST_TIMEOUT_MS,
	HOST_SIGN_IN_RESULT,
	SIGN_IN_PROVIDERS,
	isSignInAccountName,
	isSignInProvider,
	signInTargetKey,
	type HostSignInCommandRequest,
	type SignInSearch,
	type SignInTarget,
} from '../../shared/hostSignIn';

/** Every host in turn, at worst, plus the bridge's own overhead. */
const CHECK_REPLY_TIMEOUT_MS = HOST_SIGN_IN_CHECK_TIMEOUT_MS * 4 + 5_000;
/** A search asks each host twice: for its accounts, then for their logins. */
const FIND_REPLY_TIMEOUT_MS = CHECK_REPLY_TIMEOUT_MS + HOST_SIGN_IN_LIST_TIMEOUT_MS * 4;

type HostSignInResponse = SimpleResult & Partial<SignInSearch>;

export interface AccountHostsOptions {
	check?: boolean;
	find?: boolean;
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
		request.action === 'find'
			? FIND_REPLY_TIMEOUT_MS
			: request.action === 'check'
				? CHECK_REPLY_TIMEOUT_MS
				: undefined
	);
}

/** `maestro-cli account hosts [--check | --find]` */
export async function accountHosts(options: AccountHostsOptions): Promise<void> {
	const action = options.find ? 'find' : options.check ? 'check' : 'status';
	const result = await sendHostSignIn({ action }, options.json);
	const { accounts = [], hosts = [], targets = [], statuses = [], unanswered = [] } = result;
	if (options.json) {
		console.log(
			JSON.stringify(
				{
					success: true,
					accounts,
					hosts,
					targets,
					...(action === 'status' ? {} : { statuses }),
					...(action === 'find' ? { unanswered } : {}),
				},
				null,
				2
			)
		);
		return;
	}
	const silent = hosts.filter((host) => unanswered.includes(host.remoteId));
	if (silent.length > 0) {
		console.log(`No answer from ${formatNameList(silent.map((host) => host.name))}.`);
	}
	if (targets.length === 0) {
		console.log(
			action === 'find'
				? 'No host that answered is signed in to an account of this computer.'
				: 'No account is turned on for any host. Find the logins your hosts have with `account hosts --find`, or turn one on with `account host-add`.'
		);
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
		return failCommand(`--provider must be ${SIGN_IN_PROVIDERS.join(', ')}`, options.json);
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
