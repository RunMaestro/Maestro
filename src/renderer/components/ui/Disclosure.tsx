/**
 * Disclosure - a title that opens a body, closed by default. For detail most
 * readers do not need: an explanation, or a technical record kept for review.
 */

import { useId, useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';

import type { Theme } from '../../types';

export interface DisclosureProps {
	theme: Theme;
	title: string;
	/** A dimmed note beside the title: what the body covers, or its state. */
	scope?: string;
	testId: string;
	children: ReactNode;
}

/**
 * A title that opens a body. The body is not drawn while closed, so a closed
 * disclosure costs its panel nothing and reads nothing.
 */
export function Disclosure({ theme, title, scope, testId, children }: DisclosureProps) {
	const [open, setOpen] = useState(false);
	const bodyId = useId();
	return (
		<div data-testid={testId}>
			<button
				type="button"
				className="w-full text-left text-xs flex items-baseline gap-2 py-1 rounded focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2"
				style={{ color: theme.colors.textMain, outlineColor: theme.colors.accent }}
				onClick={() => setOpen((current) => !current)}
				aria-expanded={open}
				aria-controls={open ? bodyId : undefined}
				data-testid={`${testId}-toggle`}
			>
				<ChevronRight
					className={`w-3.5 h-3.5 shrink-0 self-center transition-transform ${open ? 'rotate-90' : ''}`}
					style={{ color: theme.colors.accent }}
					aria-hidden="true"
				/>
				<span className="font-medium">{title}</span>
				{scope && <span className="opacity-70">{scope}</span>}
			</button>
			{open && (
				<div id={bodyId} className="mt-1 ml-5 space-y-2 text-xs select-text">
					{children}
				</div>
			)}
		</div>
	);
}
