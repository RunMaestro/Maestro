/**
 * The host list of Sign in Everywhere: one row per SSH host under the heading
 * that says what it needs, with a pill for each account turned on there.
 * Grouping: `utils/signInHostList.ts`.
 */

import { useCallback, useRef, useState, type ReactNode, type RefObject } from 'react';
import { AlertTriangle, Check, Plus, X } from 'lucide-react';
import type { Theme } from '../types';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { useModalLayer } from '../hooks/ui/useModalLayer';
import {
	accountLabel,
	type SignInHostGroup,
	type SignInHostPair,
	type SignInHostRow,
} from '../utils/signInHostList';
import { ContextMenu, ContextMenuItem } from './ui/ContextMenu';
import { SectionHeader } from './ui/SectionHeader';
import { Spinner } from './ui/Spinner';
import { formatCalendarDay } from '../../shared/formatters';
import { toLocalYmd } from '../../shared/localDay';
import {
	HOST_SIGN_IN_LABELS,
	canHostSignIn,
	isHostSignedIn,
	type SignInAccount,
	type SignInTarget,
} from '../../shared/hostSignIn';

/** How early a login's end date is shown on its pill. */
const ENDS_SOON_MS = 7 * 24 * 60 * 60 * 1000;

interface ListActions {
	theme: Theme;
	/** A login is on screen, so no other may start. */
	busy: boolean;
	onSignIn: (targets: SignInTarget[]) => void;
	onSetTarget: (target: SignInTarget, included: boolean) => void;
}

interface AccountStatusPillProps extends ListActions {
	hostName: string;
	pair: SignInHostPair;
	checking: boolean;
	/** The row already says that the host gave no answer. */
	hideStatus: boolean;
}

function AccountStatusPill(props: AccountStatusPillProps) {
	const { theme, busy, hostName, checking, hideStatus } = props;
	const { target, status } = props.pair;
	const account = accountLabel(target);
	const name = `${account} on ${hostName}`;

	const ends = status?.expiresAt ? Date.parse(status.expiresAt) : NaN;
	const endsSoon = status?.state === 'signed-in' && ends - Date.now() < ENDS_SOON_MS;
	const healthy = !!status && isHostSignedIn(status.state) && !endsSoon;
	const label = !status
		? checking
			? 'Checking'
			: 'Not checked'
		: endsSoon
			? `Ends ${formatCalendarDay(toLocalYmd(ends)).replace(/, \d{4}$/, '')}`
			: HOST_SIGN_IN_LABELS[status.state];
	const color =
		!status || hideStatus || status.state === 'not-installed' || status.state === 'unknown'
			? theme.colors.textDim
			: healthy
				? theme.colors.success
				: status.state === 'signed-out' || status.state === 'unreachable'
					? theme.colors.error
					: theme.colors.warning;
	const canSignIn = canHostSignIn(status?.state) && !busy && !checking;
	const tooltip = [
		status?.email,
		Number.isNaN(ends) ? undefined : `Login ends ${formatCalendarDay(toLocalYmd(ends))}`,
		hideStatus ? undefined : status?.detail,
		canSignIn ? `Click to sign in ${name}` : undefined,
	]
		.filter(Boolean)
		.join('\n');

	return (
		<span
			className="group h-6 inline-flex items-center rounded-full text-xs whitespace-nowrap"
			style={{ backgroundColor: `${color}20` }}
		>
			<button
				type="button"
				onClick={() => props.onSignIn([target])}
				disabled={!canSignIn}
				className={`inline-flex items-center gap-1.5 pl-2 ${canSignIn ? 'hover:brightness-125 cursor-pointer' : 'cursor-default'}`}
				style={{ color: theme.colors.textMain }}
				title={tooltip || undefined}
				aria-label={`${name}: ${label}`}
			>
				{checking ? (
					<Spinner size={10} color={color} decorative />
				) : (
					healthy && <Check className="w-3 h-3" style={{ color }} />
				)}
				{account}
				{!hideStatus && (endsSoon || status?.state !== 'signed-in') && (
					<span style={{ color }}>{label}</span>
				)}
			</button>
			<button
				type="button"
				onClick={() => props.onSetTarget(target, false)}
				disabled={busy}
				className="ml-0.5 mr-1 p-0.5 rounded opacity-0 group-hover:opacity-60 hover:!opacity-100 focus-visible:opacity-100 transition-opacity"
				style={{ color: theme.colors.textDim }}
				title={`Turn off ${name}. The login on the host stays.`}
				aria-label={`Turn off ${name}`}
			>
				<X className="w-3 h-3" />
			</button>
		</span>
	);
}

interface AddAccountMenuProps {
	theme: Theme;
	hostName: string;
	accounts: SignInAccount[];
	anchorRef: RefObject<HTMLButtonElement>;
	align: 'start' | 'end';
	onPick: (account: SignInAccount) => void;
	onClose: () => void;
}

function AddAccountMenu(props: AddAccountMenuProps) {
	const { theme, hostName, accounts, anchorRef, align, onPick, onClose } = props;
	// Its own layer, or Escape would close the window under it.
	useModalLayer(
		MODAL_PRIORITIES.SIGN_IN_EVERYWHERE + 1,
		`Accounts to turn on for ${hostName}`,
		onClose,
		{ focusTrap: 'none' }
	);
	return (
		<ContextMenu
			theme={theme}
			anchorRef={anchorRef}
			anchorOptions={{ align }}
			excludeRefs={[anchorRef]}
			onDismiss={onClose}
			focusOnOpen
			testId="sign-in-add-account"
		>
			{accounts.map((account) => (
				<ContextMenuItem
					key={`${account.toolType}|${account.account}`}
					theme={theme}
					title={account.email}
					onClick={() => onPick(account)}
				>
					<span>{accountLabel(account)}</span>
					<span className="ml-auto pl-4" style={{ color: theme.colors.textDim }}>
						{account.account}
					</span>
				</ContextMenuItem>
			))}
		</ContextMenu>
	);
}

function AddAccountButton({
	theme,
	row,
	onSetTarget,
}: Pick<ListActions, 'theme' | 'onSetTarget'> & { row: SignInHostRow }) {
	const anchorRef = useRef<HTMLButtonElement>(null);
	const [open, setOpen] = useState(false);
	const close = useCallback(() => setOpen(false), []);
	if (row.available.length === 0) return null;
	return (
		<>
			<button
				ref={anchorRef}
				type="button"
				onClick={() => setOpen((current) => !current)}
				className="p-1 rounded opacity-60 hover:opacity-100 focus-visible:opacity-100 transition-opacity"
				style={{ color: theme.colors.textDim }}
				title={`Turn on an account for ${row.name}`}
				aria-label={`Turn on an account for ${row.name}`}
				aria-haspopup="menu"
				aria-expanded={open}
			>
				<Plus className="w-3.5 h-3.5" />
			</button>
			{open && (
				<AddAccountMenu
					theme={theme}
					hostName={row.name}
					accounts={row.available}
					anchorRef={anchorRef}
					align={row.group === 'no-accounts' ? 'start' : 'end'}
					onClose={close}
					onPick={({ toolType, account }) => {
						close();
						onSetTarget({ toolType, account, remoteId: row.remoteId }, true);
					}}
				/>
			)}
		</>
	);
}

interface SignInHostListProps extends ListActions {
	rows: SignInHostRow[];
	/** Hosts being asked right now, by remote id. */
	asking: ReadonlySet<string>;
	/** Pairs being asked right now, by `signInTargetKey`. */
	checking: ReadonlySet<string>;
}

export function SignInHostList({ rows, asking, checking, ...actions }: SignInHostListProps) {
	const { theme, busy, onSignIn, onSetTarget } = actions;

	/** One size for every state, so nothing moves when a host starts or stops being asked. */
	const askingMark = (row: SignInHostRow) => (
		<span className="inline-flex w-3 h-3 shrink-0">
			{asking.has(row.remoteId) && (
				<Spinner size={12} color={theme.colors.accent} ariaLabel={`Asking ${row.name}`} />
			)}
		</span>
	);

	const hostRow = (row: SignInHostRow) => (
		<div
			key={row.remoteId}
			role="listitem"
			className="flex items-start gap-3 px-4 py-1.5 text-xs"
			data-testid={`sign-in-host-${row.remoteId}`}
		>
			<span className="w-44 shrink-0 h-6 flex items-center gap-2">
				<span
					className="truncate font-medium"
					style={{ color: theme.colors.textMain }}
					title={row.name}
				>
					{row.name}
				</span>
				{askingMark(row)}
			</span>
			<span className="flex-1 min-w-0 min-h-6 flex flex-wrap items-center gap-1.5">
				{row.problem && (
					<span
						className="inline-flex items-start gap-1.5 min-w-0 leading-6 select-text"
						style={{ color: theme.colors.textDim }}
					>
						<AlertTriangle
							className="w-3 h-3 mt-1.5 shrink-0"
							style={{ color: theme.colors.warning }}
						/>
						<span className="min-w-0 break-words">{row.problem}</span>
					</span>
				)}
				{row.pairs.map((pair) => (
					<AccountStatusPill
						key={pair.key}
						{...actions}
						hostName={row.name}
						pair={pair}
						checking={checking.has(pair.key)}
						hideStatus={row.group === 'no-answer'}
					/>
				))}
			</span>
			<span className="shrink-0 h-6 flex items-center gap-1">
				{row.due.length > 0 && row.group !== 'no-answer' && (
					<button
						type="button"
						disabled={busy}
						onClick={() => onSignIn(row.due)}
						className="px-2 py-0.5 rounded border whitespace-nowrap hover:bg-white/5 disabled:opacity-50 disabled:pointer-events-none"
						style={{ borderColor: theme.colors.accent, color: theme.colors.accent }}
						aria-label={`Sign in ${row.name}`}
					>
						Sign In
					</button>
				)}
				{row.group !== 'no-answer' && (
					<AddAccountButton theme={theme} row={row} onSetTarget={onSetTarget} />
				)}
			</span>
		</div>
	);

	/** A host with nothing to say needs its name only, so several share a line. */
	const hostName = (row: SignInHostRow) => (
		<span
			key={row.remoteId}
			role="listitem"
			className="inline-flex items-center gap-1 h-6 text-xs whitespace-nowrap"
			style={{ color: theme.colors.textDim }}
			data-testid={`sign-in-host-${row.remoteId}`}
		>
			{row.group === 'asking' && askingMark(row)}
			{row.name}
			{row.group === 'no-accounts' && (
				<>
					<AddAccountButton theme={theme} row={row} onSetTarget={onSetTarget} />
					{asking.has(row.remoteId) && askingMark(row)}
				</>
			)}
		</span>
	);

	const section = (
		group: SignInHostGroup,
		label: string,
		color: string,
		draw: (row: SignInHostRow) => ReactNode,
		listClass = ''
	) => {
		const own = rows.filter((row) => row.group === group);
		if (own.length === 0) return null;
		return (
			<section aria-label={label}>
				<SectionHeader label={label.toUpperCase()} color={color} />
				<div role="list" className={listClass}>
					{own.map(draw)}
				</div>
			</section>
		);
	};

	const nameLine = 'flex flex-wrap gap-x-5 gap-y-1 px-4 py-1.5';
	return (
		<div className="pb-3">
			{section('needs-login', 'Needs a login', theme.colors.error, hostRow)}
			{section('signed-in', 'Signed in', theme.colors.success, hostRow)}
			{section('no-answer', 'No answer', theme.colors.warning, hostRow)}
			{section('no-accounts', 'No accounts', theme.colors.textDim, hostName, nameLine)}
			{section('asking', 'Asking', theme.colors.accent, hostName, nameLine)}
		</div>
	);
}
