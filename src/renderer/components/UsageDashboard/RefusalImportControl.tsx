/**
 * RefusalImportControl - reads past refusals out of the transcripts on this machine,
 * from the Refusals tab. It starts on a click and never by itself. Main owns the
 * import, so one started here, in another window or from the CLI shows alike.
 */

import { memo, useCallback, useEffect, useState } from 'react';
import type { Theme } from '../../types';
import { ipcErrorMessage } from '../../../shared/serializeError';
import {
	describeRefusalImport,
	REFUSAL_IMPORT_DEFAULT_DAYS,
	type RefusalImportState,
} from '../../../shared/refusalImport';

const POLL_MS = 500;

interface RefusalImportControlProps {
	theme: Theme;
}

export const RefusalImportControl = memo(function RefusalImportControl({
	theme,
}: RefusalImportControlProps) {
	const [state, setState] = useState<RefusalImportState | null>(null);
	const [error, setError] = useState<string | null>(null);
	const running = state?.status === 'running';

	const run = useCallback(async (request: () => Promise<RefusalImportState>) => {
		try {
			const next = await request();
			setError(null);
			setState(next);
		} catch (failure) {
			setError(ipcErrorMessage(failure, 'The import could not be reached'));
		}
	}, []);

	useEffect(() => {
		void run(() => window.maestro.stats.getRefusalImport());
	}, [run]);

	useEffect(() => {
		if (!running) return;
		const timer = setInterval(
			() => void run(() => window.maestro.stats.getRefusalImport()),
			POLL_MS
		);
		return () => clearInterval(timer);
	}, [running, run]);

	const message = error ?? (state && state.status !== 'idle' ? describeRefusalImport(state) : null);
	const failed = error !== null || state?.status === 'failed';

	return (
		<div
			className="flex flex-wrap items-center gap-3 text-xs"
			style={{ color: theme.colors.textDim }}
			data-testid="refusal-import"
		>
			<button
				type="button"
				className="px-3 py-1 rounded text-xs whitespace-nowrap"
				style={{ backgroundColor: theme.colors.accent, color: theme.colors.accentForeground }}
				title="Reads the Claude Code transcripts on this machine. Imported refusals are counts, with no rate."
				onClick={() =>
					void run(() =>
						running
							? window.maestro.stats.cancelRefusalImport()
							: window.maestro.stats.startRefusalImport(REFUSAL_IMPORT_DEFAULT_DAYS)
					)
				}
			>
				{running ? 'Cancel Import' : `Import Last ${REFUSAL_IMPORT_DEFAULT_DAYS} Days`}
			</button>
			{message && (
				<span role="status" style={failed ? { color: theme.colors.error } : undefined}>
					{message}
				</span>
			)}
		</div>
	);
});
