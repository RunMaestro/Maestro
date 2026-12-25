/** The few shared pieces every Pianola page is made of. Styles live in `pianola.css`. */

import {
	useEffect,
	useRef,
	type ButtonHTMLAttributes,
	type CSSProperties,
	type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Info, type LucideIcon } from 'lucide-react';
import type { Theme } from '../../types';
import { ConfirmModal } from '../ConfirmModal';
import { describeFailure } from './failure';

/**
 * One meaning per tone, the same as the agent dots in the Left Bar: `warn` waits on
 * the user, `bad` failed, `busy` works, `idle` rests. `on` is Pianola itself doing
 * its job, `off` is switched off or over.
 */
export type Tone = 'on' | 'warn' | 'bad' | 'busy' | 'idle' | 'off';

export function PnlButton({
	kind,
	className = '',
	...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
	kind?: 'primary' | 'quiet' | 'danger' | 'danger-solid';
}) {
	return <button type="button" className={`pnl-btn ${className}`} data-kind={kind} {...rest} />;
}

/** Status dot. Always beside words that say the same thing, so it stays unlabeled. */
export function Dot({ tone }: { tone: Tone }) {
	return <span className="pnl-dot" data-tone={tone} aria-hidden="true" />;
}

/** What sort of thing a card is, in a word and a color that agree. */
export function Kind({
	tone,
	icon: Icon,
	children,
}: {
	tone: Tone;
	icon: LucideIcon;
	children: ReactNode;
}) {
	return (
		<span className="pnl-kind" data-tone={tone}>
			<Icon className="w-3.5 h-3.5" aria-hidden="true" />
			{children}
		</span>
	);
}

/** A second step inside a card: says what will happen, then asks. Focus starts on the way back. */
export function ConfirmRow({
	children,
	confirm,
	cancel,
	danger,
	busy,
	onConfirm,
	onCancel,
}: {
	children: ReactNode;
	confirm: string;
	cancel: string;
	danger?: boolean;
	busy?: boolean;
	onConfirm: () => void;
	onCancel: () => void;
}) {
	const row = useRef<HTMLDivElement>(null);
	useEffect(() => row.current?.querySelector<HTMLButtonElement>('[data-back]')?.focus(), []);
	return (
		<div ref={row} className="pnl-confirm" role="group" aria-label={confirm}>
			<span>{children}</span>
			<div className="pnl-actions">
				<PnlButton data-back="" onClick={onCancel}>
					{cancel}
				</PnlButton>
				<PnlButton kind={danger ? 'danger' : undefined} disabled={busy} onClick={onConfirm}>
					{confirm}
				</PnlButton>
			</div>
		</div>
	);
}

/** The app's confirmation dialog, named after what it does, with the safe button focused. */
export function ConfirmDialog({
	theme,
	title,
	confirm,
	children,
	onConfirm,
	onClose,
}: {
	theme: Theme;
	title: string;
	confirm: string;
	/** What it means, in a sentence or two. */
	children: string;
	onConfirm: () => void;
	onClose: () => void;
}) {
	// The page is a size container, which would trap a fixed dialog inside it.
	return createPortal(
		<div className="pnl-dialog">
			<ConfirmModal
				theme={theme}
				title={title}
				message={children}
				confirmLabel={confirm}
				initialFocus="cancel"
				onConfirm={onConfirm}
				onClose={onClose}
			/>
		</div>,
		document.body
	);
}

export function Notice({
	tone,
	children,
	action,
}: {
	tone: 'warning' | 'error' | 'accent-color';
	children: ReactNode;
	action?: ReactNode;
}) {
	const Icon = tone === 'accent-color' ? Info : AlertTriangle;
	return (
		<div
			className="pnl-notice"
			role={tone === 'error' ? 'alert' : 'status'}
			style={{ '--pnl-tone': `var(--${tone})` } as CSSProperties}
		>
			<Icon className="w-4 h-4" aria-hidden="true" />
			<div>{children}</div>
			{action}
		</div>
	);
}

/** An error in words the user can act on. The raw message waits behind a disclosure. */
export function FailureNotice({
	what,
	error,
	action,
}: {
	/** What did not happen, as a short clause: "The rules could not be loaded". */
	what: string;
	error: string;
	action?: ReactNode;
}) {
	const { message, detail } = describeFailure(what, error);
	return (
		<Notice tone="error" action={action}>
			{message}
			{detail && (
				<details className="pnl-more mt-1">
					<summary>Details</summary>
					<code className="pnl-detail">{detail}</code>
				</details>
			)}
		</Notice>
	);
}

export function Section({
	title,
	action,
	children,
}: {
	title: string;
	action?: ReactNode;
	children: ReactNode;
}) {
	return (
		<section className="pnl-section" aria-label={title}>
			<div className="pnl-section-head">
				<h3>{title}</h3>
				{action}
			</div>
			{children}
		</section>
	);
}
