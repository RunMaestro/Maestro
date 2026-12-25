/** The few shared pieces every Pianola page is made of. Styles live in `pianola.css`. */

import type { ButtonHTMLAttributes, CSSProperties, ReactNode } from 'react';
import { AlertTriangle, Info } from 'lucide-react';
import { describeFailure } from './failure';

export type Tone = 'on' | 'warn' | 'bad' | 'busy' | 'off' | 'none';

export function PnlButton({
	kind,
	className = '',
	...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
	kind?: 'primary' | 'quiet' | 'danger';
}) {
	return <button type="button" className={`pnl-btn ${className}`} data-kind={kind} {...rest} />;
}

/** Status dot. Always beside words that say the same thing, so it stays unlabeled. */
export function Dot({ tone }: { tone: Tone }) {
	return <span className="pnl-dot" data-tone={tone} aria-hidden="true" />;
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
