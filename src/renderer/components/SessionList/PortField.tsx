import { useEffect, useState } from 'react';
import type { Theme } from '../../types';
import { isImeComposing } from '../../utils/ime';

/** Below this, a port needs administrator rights on most systems. */
const MIN_PORT = 1024;
const MAX_PORT = 65535;

interface PortFieldProps {
	theme: Theme;
	port: number;
	/** Called once per edit, on Enter or blur, with a port in range that differs from `port`. */
	onCommit: (port: number) => void;
	ariaLabel: string;
	/** Under the field. */
	hint?: string;
}

/** A port number the user types in the LIVE panel. Nothing applies until Enter or blur. */
export function PortField({ theme, port, onCommit, ariaLabel, hint }: PortFieldProps) {
	const [draft, setDraft] = useState(String(port));
	useEffect(() => setDraft(String(port)), [port]);

	const commit = () => {
		const next = draft === '' ? port : Math.max(MIN_PORT, Math.min(MAX_PORT, Number(draft)));
		setDraft(String(next));
		if (next !== port) onCommit(next);
	};

	return (
		<div className="mt-2">
			<input
				type="text"
				inputMode="numeric"
				pattern="[0-9]*"
				aria-label={ariaLabel}
				value={draft}
				onChange={(e) => setDraft(e.target.value.replace(/[^0-9]/g, ''))}
				onBlur={commit}
				onKeyDown={(e) => {
					// Blur commits, so Enter must not commit as well.
					if (e.key === 'Enter' && !isImeComposing(e)) e.currentTarget.blur();
				}}
				className="w-full px-2 py-1 text-xs-plus font-mono rounded border outline-none"
				style={{
					backgroundColor: theme.colors.bgActivity,
					borderColor: theme.colors.border,
					color: theme.colors.textMain,
				}}
			/>
			{hint && (
				<div className="text-3xs mt-1" style={{ color: theme.colors.textDim, opacity: 0.7 }}>
					{hint}
				</div>
			)}
		</div>
	);
}
