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
	/** Beside the field. */
	hint?: string;
}

/** A port number the user types in the Remote Control modal. Nothing applies until Enter or blur. */
export function PortField({ theme, port, onCommit, ariaLabel, hint }: PortFieldProps) {
	const [draft, setDraft] = useState(String(port));
	useEffect(() => setDraft(String(port)), [port]);

	const commit = () => {
		const next = draft === '' ? port : Math.max(MIN_PORT, Math.min(MAX_PORT, Number(draft)));
		setDraft(String(next));
		if (next !== port) onCommit(next);
	};

	return (
		<div className="mt-2 flex items-center gap-2">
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
				className="w-24 px-2 py-1 text-xs font-mono rounded border focus-ring"
				style={{
					backgroundColor: theme.colors.bgActivity,
					borderColor: theme.colors.border,
					color: theme.colors.textMain,
				}}
			/>
			{hint && (
				<div className="text-xs" style={{ color: theme.colors.textDim }}>
					{hint}
				</div>
			)}
		</div>
	);
}
