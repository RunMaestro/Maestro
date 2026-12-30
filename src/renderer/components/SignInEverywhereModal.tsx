/**
 * Sign in Everywhere: every provider account of this computer against every SSH
 * host, and one login after another where a host is signed out.
 *
 * Each login is the provider's own, run on the host it is for. Nothing is copied
 * between computers, and a host is asked nothing until the user turns an account
 * on for it or asks for Find Logins. Rules: `src/shared/hostSignIn.ts`. CLI: `maestro-cli account hosts`,
 * `host-add`, `host-remove` and `sign-in`.
 */

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { ExternalLink, KeyRound, Plus, RefreshCw, Search, X } from 'lucide-react';
import type { Theme } from '../types';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { selectModalData, selectModalOpen, useModalStore } from '../stores/modalStore';
import { useHostSignIn } from '../hooks/agent/useHostSignIn';
import { signInQueueReducer } from '../utils/signInQueue';
import { openUrl } from '../utils/openUrl';
import { LoginTerminal, loginPtySessionId, type LoginTerminalStatus } from './LoginTerminal';
import { Modal } from './ui/Modal';
import { HelpHoverIcon } from './ui/HelpHoverIcon';
import { Spinner } from './ui/Spinner';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import { providerProfileShortLabel } from '../../shared/providerProfiles';
import { formatCalendarDay, formatCountNoun, formatNameList } from '../../shared/formatters';
import { toLocalYmd } from '../../shared/localDay';
import { CLAUDE_TOKEN_FILE } from '../../shared/claudeTokenFile';
import {
	HOST_SIGN_IN_LABELS,
	buildHostLoginCommand,
	canHostSignIn,
	isHostLoginFound,
	isHostSignedIn,
	isProviderSignInUrl,
	needsHostSignIn,
	signInTargetKey,
	type HostSignInStatus,
	type SignInAccount,
	type SignInTarget,
} from '../../shared/hostSignIn';

/** A login URL arrives in pieces. Open it once it has stopped growing. */
const LOGIN_URL_SETTLE_MS = 600;
/** How early a login's end date is shown in place of "Signed in". */
const ENDS_SOON_MS = 7 * 24 * 60 * 60 * 1000;

const BUTTON_CLASS =
	'inline-flex items-center gap-1.5 px-3 py-1 rounded border text-xs whitespace-nowrap transition-colors hover:bg-white/5 disabled:opacity-50 disabled:pointer-events-none';

export function SignInEverywhereModalHost({ theme }: { theme: Theme }) {
	const isOpen = useModalStore(selectModalOpen('signInEverywhere'));
	const data = useModalStore(selectModalData('signInEverywhere'));
	if (!isOpen) return null;
	return (
		<SignInEverywhereModal
			theme={theme}
			startRequest={data?.startRequest}
			onClose={() => useModalStore.getState().closeModal('signInEverywhere')}
		/>
	);
}

/** "Codex work", "Claude Code default": the account with its provider, which two may share a name across. */
function accountLabel({ toolType, account }: Pick<SignInAccount, 'toolType' | 'account'>): string {
	const provider = getAgentDisplayName(toolType);
	const label = providerProfileShortLabel(toolType, account);
	return label.startsWith(provider) ? label : `${provider} ${label}`;
}

interface CellProps {
	theme: Theme;
	/** "Codex work on devbox", for labels and tooltips. */
	name: string;
	included: boolean;
	status: HostSignInStatus | undefined;
	checking: boolean;
	/** A login or a search is running, so no login may start. */
	busy: boolean;
	onInclude: () => void;
	onExclude: () => void;
	onSignIn: () => void;
}

function SignInCell(props: CellProps) {
	const { theme, name, included, status, checking, busy } = props;
	if (!included) {
		return (
			<button
				type="button"
				onClick={props.onInclude}
				className="p-1 rounded opacity-40 hover:opacity-100 focus-visible:opacity-100 transition-opacity"
				style={{ color: theme.colors.textDim }}
				title={`Turn on ${name}`}
				aria-label={`Turn on ${name}`}
			>
				<Plus className="w-3.5 h-3.5" />
			</button>
		);
	}

	const ends = status?.expiresAt ? Date.parse(status.expiresAt) : NaN;
	const endsSoon = status?.state === 'signed-in' && ends - Date.now() < ENDS_SOON_MS;
	const label = !status
		? 'Not checked'
		: endsSoon
			? `Ends ${formatCalendarDay(toLocalYmd(ends)).replace(/, \d{4}$/, '')}`
			: HOST_SIGN_IN_LABELS[status.state];
	const color = !status
		? theme.colors.textDim
		: isHostSignedIn(status.state) && !endsSoon
			? theme.colors.success
			: status.state === 'signed-out' || status.state === 'unreachable'
				? theme.colors.error
				: status.state === 'not-installed' || status.state === 'unknown'
					? theme.colors.textDim
					: theme.colors.warning;
	const canSignIn = canHostSignIn(status?.state) && !busy && !checking;
	const tooltip = [
		status?.email,
		Number.isNaN(ends) ? undefined : `Login ends ${formatCalendarDay(toLocalYmd(ends))}`,
		status?.detail,
		canSignIn ? `Click to sign in ${name}` : undefined,
	]
		.filter(Boolean)
		.join('\n');

	return (
		<div className="group inline-flex items-center gap-1">
			<button
				type="button"
				onClick={props.onSignIn}
				disabled={!canSignIn}
				className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs whitespace-nowrap ${canSignIn ? 'hover:brightness-125 cursor-pointer' : 'cursor-default'}`}
				style={{ color, backgroundColor: `${color}20` }}
				title={tooltip || undefined}
				aria-label={`${name}: ${label}`}
			>
				{checking && <Spinner size={10} color={color} decorative />}
				{label}
			</button>
			<button
				type="button"
				onClick={props.onExclude}
				disabled={busy}
				className="p-0.5 rounded opacity-0 group-hover:opacity-60 hover:!opacity-100 focus-visible:opacity-100 transition-opacity"
				style={{ color: theme.colors.textDim }}
				title={`Turn off ${name}. The login on the host stays.`}
				aria-label={`Turn off ${name}`}
			>
				<X className="w-3 h-3" />
			</button>
		</div>
	);
}

interface SignInEverywhereModalProps {
	theme: Theme;
	/** Set, and changed, by each `maestro-cli account sign-in`: start the logins that are due. */
	startRequest?: number;
	onClose: () => void;
}

export function SignInEverywhereModal({
	theme,
	startRequest,
	onClose,
}: SignInEverywhereModalProps) {
	const { overview, statuses, checking, checkedOnce, error, check, finding, find, setTarget } =
		useHostSignIn();
	const [findResult, setFindResult] = useState<string | null>(null);
	const [queue, dispatch] = useReducer(signInQueueReducer, null);
	const [loginUrl, setLoginUrl] = useState<string | null>(null);

	const accounts = overview?.accounts ?? [];
	const hosts = overview?.hosts ?? [];
	const targets = useMemo(() => overview?.targets ?? [], [overview]);
	const included = useMemo(() => new Set(targets.map(signInTargetKey)), [targets]);
	const due = targets.filter((t) => needsHostSignIn(statuses.get(signInTargetKey(t))?.state));

	const describe = (target: Pick<SignInTarget, 'toolType' | 'account' | 'remoteId'>) =>
		`${accountLabel(target)} on ${hosts.find((h) => h.remoteId === target.remoteId)?.name ?? 'host'}`;

	const handleFind = async () => {
		setFindResult(null);
		const search = await find();
		if (!search) return;
		const found = search.statuses.filter((status) => isHostLoginFound(status.state));
		const silent = search.hosts
			.filter((host) => search.unanswered.includes(host.remoteId))
			.map((host) => host.name);
		setFindResult(
			[
				found.length === 0
					? 'No host that answered is signed in to one of these accounts.'
					: `Found ${formatCountNoun(found.length, 'login')} on ${formatCountNoun(new Set(found.map((status) => status.remoteId)).size, 'host')}.`,
				silent.length > 0 && `No answer from ${formatNameList(silent)}.`,
			]
				.filter(Boolean)
				.join(' ')
		);
	};

	// A start request waits for the first check, then runs once.
	const handledStartRef = useRef<number | undefined>(undefined);
	useEffect(() => {
		if (startRequest === undefined || handledStartRef.current === startRequest) return;
		if (!checkedOnce || queue) return;
		handledStartRef.current = startRequest;
		dispatch({ type: 'start', targets: due });
	}, [startRequest, checkedOnce, queue, due]);

	const current = queue?.targets[queue.index];
	const attempt = queue?.attempt;
	// One terminal per attempt: a retry must not type into the shell that ended.
	const ptySessionId = useMemo(
		() => (attempt === undefined ? '' : loginPtySessionId('host-sign-in')),
		[attempt]
	);
	const currentAccount: SignInAccount | undefined =
		current &&
		accounts.find((a) => a.toolType === current.toolType && a.account === current.account);
	const commandLine = current
		? buildHostLoginCommand(current, {
				email: currentAccount?.email,
				binaryPath: statuses.get(signInTargetKey(current))?.binaryPath,
			})
		: '';

	useEffect(() => setLoginUrl(null), [ptySessionId]);

	// The page opens by itself once per login, in the browser the user is signed
	// in to: a Maestro browser tab would open behind this window.
	const openedForRef = useRef('');
	useEffect(() => {
		if (!loginUrl || openedForRef.current === ptySessionId) return;
		const timer = setTimeout(() => {
			openedForRef.current = ptySessionId;
			openUrl(`system+${loginUrl}`);
		}, LOGIN_URL_SETTLE_MS);
		return () => clearTimeout(timer);
	}, [loginUrl, ptySessionId]);

	const handleLoginUrl = useCallback(
		(url: string) => {
			if (current && isProviderSignInUrl(current.toolType, url)) setLoginUrl(url);
		},
		[current]
	);

	const handleTerminalStatus = useCallback(
		(status: LoginTerminalStatus, problem: string | null) => {
			if (status === 'failed') {
				dispatch({ type: 'login-failed', problem: problem ?? 'The login could not start.' });
			}
		},
		[]
	);

	const verifying = queue?.phase === 'verifying' ? current : undefined;
	useEffect(() => {
		if (!verifying) return;
		let superseded = false;
		void check([verifying]).then(([status]) => {
			if (!superseded) dispatch({ type: 'verified', status });
		});
		return () => {
			superseded = true;
		};
	}, [verifying, check]);

	const headerActions = (
		<div className="flex items-center gap-2">
			<button
				type="button"
				className={BUTTON_CLASS}
				style={{
					borderColor: targets.length === 0 ? theme.colors.accent : theme.colors.border,
					color: theme.colors.textMain,
				}}
				disabled={finding || !!queue || hosts.length === 0 || accounts.length === 0}
				onClick={() => void handleFind()}
				title="Ask every host which of these accounts it is signed in to, and turn those on"
				data-testid="sign-in-everywhere-find"
			>
				{finding ? <Spinner size={12} decorative /> : <Search className="w-3 h-3" />}
				Find Logins
			</button>
			<button
				type="button"
				className={BUTTON_CLASS}
				style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
				disabled={finding || checking.size > 0 || targets.length === 0}
				onClick={() => void check()}
			>
				{checking.size > 0 ? <Spinner size={12} decorative /> : <RefreshCw className="w-3 h-3" />}
				Check Again
			</button>
			<button
				type="button"
				className={BUTTON_CLASS}
				style={{
					borderColor: theme.colors.accent,
					backgroundColor: theme.colors.accent,
					color: theme.colors.accentForeground,
				}}
				disabled={finding || !!queue || due.length === 0}
				onClick={() => dispatch({ type: 'start', targets: due })}
				data-testid="sign-in-everywhere-start"
			>
				Sign In {due.length}
			</button>
		</div>
	);

	return (
		<Modal
			theme={theme}
			title="Sign in Everywhere"
			headerVariant="surface"
			headerIcon={<KeyRound className="w-5 h-5" style={{ color: theme.colors.accent }} />}
			headerActions={headerActions}
			priority={MODAL_PRIORITIES.SIGN_IN_EVERYWHERE}
			onClose={onClose}
			resizeKey="sign-in-everywhere"
			defaultSize={{ width: 1040, height: 760 }}
			minSize={{ width: 660, height: 420 }}
			contentClassName="flex-1 min-h-0 flex flex-col gap-3 p-4 select-none"
			testId="sign-in-everywhere-modal"
		>
			<div
				className="flex items-start gap-1 text-xs shrink-0"
				style={{ color: theme.colors.textDim }}
			>
				<p>
					{overview && targets.length === 0
						? 'No host has been asked yet. Find Logins asks each one which of these accounts it is signed in to, and turns those on. '
						: 'Find Logins turns on the accounts that are signed in already. '}
					Turn on any other with +. Each host signs in for itself and keeps its own login; nothing
					is copied between computers. Hosts linked without SSH sign in on their own screen.
				</p>
				<HelpHoverIcon
					theme={theme}
					ariaLabel="Fewer Claude logins on many hosts"
					iconClassName="w-3.5 h-3.5"
					label={
						<>
							<strong>Many hosts?</strong> Run <code>claude setup-token</code> once a year for each
							Claude account and keep the tokens in <code>{CLAUDE_TOKEN_FILE}</code> on each host,
							one <code>.claude-work=token</code> line per account, readable only by you. Agents
							there use them with no login. Maestro never sees or copies a token.
						</>
					}
				/>
			</div>
			{(finding || findResult) && (
				<p
					className="text-xs shrink-0 select-text"
					style={{ color: theme.colors.textMain }}
					role="status"
				>
					{finding ? `Asking ${formatCountNoun(hosts.length, 'host')}...` : findResult}
				</p>
			)}
			{error && (
				<p className="text-xs shrink-0 select-text" style={{ color: theme.colors.error }}>
					{error}
				</p>
			)}

			<div
				className={`overflow-auto scrollbar-thin rounded border ${queue ? 'max-h-[40%] shrink-0' : 'flex-1 min-h-0'}`}
				style={{ borderColor: theme.colors.border }}
			>
				{!overview ? (
					<div className="flex justify-center py-12">{!error && <Spinner size={18} />}</div>
				) : hosts.length === 0 || accounts.length === 0 ? (
					<p className="py-12 text-center text-sm" style={{ color: theme.colors.textDim }}>
						{hosts.length === 0
							? 'No SSH remotes. Add one in Settings, SSH Hosts.'
							: 'No Claude Code, Codex or Antigravity account on this computer.'}
					</p>
				) : (
					<table className="text-xs border-collapse min-w-full">
						<thead>
							<tr>
								<th
									className="sticky top-0 left-0 z-20 px-3 py-2 text-left font-medium"
									style={{ backgroundColor: theme.colors.bgSidebar, color: theme.colors.textDim }}
								>
									Host
								</th>
								{accounts.map((account) => (
									<th
										key={`${account.toolType}|${account.account}`}
										className="sticky top-0 z-10 px-3 py-2 text-left font-medium whitespace-nowrap"
										style={{
											backgroundColor: theme.colors.bgSidebar,
											color: theme.colors.textMain,
										}}
										title={account.email}
									>
										<div>{accountLabel(account)}</div>
										<div className="font-normal" style={{ color: theme.colors.textDim }}>
											{account.account}
										</div>
									</th>
								))}
							</tr>
						</thead>
						<tbody>
							{hosts.map((host) => (
								<tr key={host.remoteId} style={{ borderTop: `1px solid ${theme.colors.border}` }}>
									<th
										scope="row"
										className="sticky left-0 z-10 px-3 py-2 text-left font-medium whitespace-nowrap"
										style={{
											backgroundColor: theme.colors.bgSidebar,
											color: theme.colors.textMain,
										}}
									>
										{host.name}
									</th>
									{accounts.map(({ toolType, account }) => {
										const target: SignInTarget = { toolType, account, remoteId: host.remoteId };
										const key = signInTargetKey(target);
										return (
											<td key={key} className="px-3 py-1.5">
												<SignInCell
													theme={theme}
													name={describe(target)}
													included={included.has(key)}
													status={statuses.get(key)}
													checking={checking.has(key)}
													busy={!!queue || finding}
													onInclude={() => void setTarget(target, true)}
													onExclude={() => void setTarget(target, false)}
													onSignIn={() => dispatch({ type: 'start', targets: [target] })}
												/>
											</td>
										);
									})}
								</tr>
							))}
						</tbody>
					</table>
				)}
			</div>

			{queue && current && (
				<div className="flex-1 min-h-0 flex flex-col gap-2" data-testid="sign-in-everywhere-login">
					<div className="flex items-center gap-2 shrink-0 text-sm">
						<span
							className="min-w-0 truncate select-text"
							style={{ color: theme.colors.textMain }}
							title={currentAccount?.email}
						>
							{queue.index + 1} of {queue.targets.length}: {describe(current)}
							{currentAccount?.email ? `, as ${currentAccount.email}` : ''}
						</span>
						<div className="ml-auto flex items-center gap-2 shrink-0">
							{loginUrl && queue.phase === 'signing-in' && (
								<button
									type="button"
									className={BUTTON_CLASS}
									style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
									onClick={() => openUrl(`system+${loginUrl}`)}
								>
									<ExternalLink className="w-3 h-3" />
									Open Sign-In Page
								</button>
							)}
							{queue.phase === 'stuck' && (
								<button
									type="button"
									className={BUTTON_CLASS}
									style={{ borderColor: theme.colors.accent, color: theme.colors.accent }}
									onClick={() => dispatch({ type: 'retry' })}
								>
									Retry
								</button>
							)}
							<button
								type="button"
								className={BUTTON_CLASS}
								style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
								onClick={() => dispatch({ type: 'skip' })}
							>
								Skip
							</button>
							<button
								type="button"
								className={BUTTON_CLASS}
								style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
								onClick={() => dispatch({ type: 'stop' })}
							>
								Stop
							</button>
						</div>
					</div>
					{queue.phase !== 'signing-in' && (
						<p
							className="text-xs shrink-0 select-text"
							style={{
								color: queue.phase === 'stuck' ? theme.colors.warning : theme.colors.textDim,
							}}
						>
							{queue.phase === 'stuck'
								? queue.problem
								: 'Asking the host whether it is signed in...'}
						</p>
					)}
					<LoginTerminal
						key={ptySessionId}
						theme={theme}
						ptySessionId={ptySessionId}
						commandLine={commandLine}
						spawn={{
							sshConfig: { enabled: true, remoteId: current.remoteId },
							// This computer's account variables must not follow the login there.
							omitLocalEnv: true,
						}}
						onStatusChange={handleTerminalStatus}
						onExit={(exitCode) => dispatch({ type: 'login-ended', exitCode })}
						onLoginUrl={handleLoginUrl}
						testIdPrefix="host-sign-in"
					/>
				</div>
			)}
		</Modal>
	);
}
