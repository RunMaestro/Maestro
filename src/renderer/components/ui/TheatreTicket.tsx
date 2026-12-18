import type { CSSProperties, ReactNode } from 'react';
import './TheatreModal.css';
import './TheatreTicket.css';

/**
 * The house's admission ticket (the runmaestro.ai `.v3-ticket`, untilted): cream
 * card stock with a perforated stub on the left, notched top and bottom where
 * it tears, and a dashed inner rule round the body. Stock and ink are fixed
 * (THEATRE_COLORS.ticket / ticketInk), so it reads the same in every theme.
 *
 * The stub always opens with the small "Admit One" line; whatever the caller
 * passes follows it. The body takes a heading, `TheatreTicketRow`s in a
 * `theatre-ticket-grid`, and optional `TheatreTicketLine`s at the foot.
 */
interface TheatreTicketProps {
	/** What the stub shows under "Admit One". */
	stub: ReactNode;
	/** The stub's width, px. The notches sit on its edge. */
	stubWidth?: number;
	children: ReactNode;
	className?: string;
	testId?: string;
}

export function TheatreTicket({
	stub,
	stubWidth = 132,
	children,
	className = '',
	testId,
}: TheatreTicketProps) {
	return (
		<div
			className={`theatre-ticket ${className}`.trim()}
			style={{ '--stub': `${stubWidth}px` } as CSSProperties}
			data-testid={testId}
		>
			<div className="theatre-ticket-stub">
				<span className="theatre-mono theatre-ticket-admit">Admit One</span>
				{stub}
			</div>
			<div className="theatre-ticket-body">{children}</div>
		</div>
	);
}

/** The small letterspaced heading at the top of a ticket's body. */
export function TheatreTicketHeading({ children }: { children: ReactNode }) {
	return <h3 className="theatre-mono theatre-ticket-heading m-0">{children}</h3>;
}

/** One printed line of a ticket: the label left, the value right in mono. */
export function TheatreTicketRow({
	label,
	children,
	testId,
}: {
	label: string;
	children: ReactNode;
	testId?: string;
}) {
	return (
		<div>
			<span>{label}</span>
			<span className="theatre-ticket-value" data-testid={testId}>
				{children}
			</span>
		</div>
	);
}

/** A line across the foot of the body, under a rule (a note, a total). */
export function TheatreTicketLine({
	children,
	className = '',
}: {
	children: ReactNode;
	className?: string;
}) {
	return <div className={`theatre-ticket-line ${className}`.trim()}>{children}</div>;
}
