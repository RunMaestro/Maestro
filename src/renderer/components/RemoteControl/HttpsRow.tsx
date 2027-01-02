import { memo, useCallback, useState } from 'react';
import type { Theme } from '../../types';
import {
	httpsCertificateUrl,
	type WebHttpsChange,
	type WebHttpsStatus,
} from '../../../shared/webHttps';
import { safeClipboardWrite } from '../../utils/clipboard';
import { flashCopiedToClipboard } from '../../utils/flashCopiedToClipboard';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import { PortField } from './PortField';
import { RemoteControlRow } from './RemoteControlRow';

interface HttpsRowProps {
	theme: Theme;
	https: WebHttpsStatus;
	changeHttps: (change: WebHttpsChange) => Promise<string | null>;
	/** Green used for "on" across the modal. */
	activeColor: string;
}

/**
 * The Remote Control modal's HTTPS setting: a second address for clients that
 * refuse plain HTTP. The certificate is self-signed, so the row also hands out
 * the link a device opens to trust it.
 */
export const HttpsRow = memo(function HttpsRow({
	theme,
	https,
	changeHttps,
	activeColor,
}: HttpsRowProps) {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const change = useCallback(
		async (next: WebHttpsChange) => {
			setPending(true);
			setError(null);
			try {
				setError(await changeHttps(next));
			} finally {
				setPending(false);
			}
		},
		[changeHttps]
	);

	const shownError = https.error ?? error;
	const url = https.url;

	return (
		<RemoteControlRow
			theme={theme}
			title="HTTPS"
			description="For apps that refuse plain HTTP. Browsers warn you the first time."
			control={
				<ToggleSwitch
					checked={https.enabled}
					onChange={(next) => void change({ enabled: next })}
					theme={theme}
					activeColor={activeColor}
					busy={pending}
					ariaLabel="HTTPS"
					title={https.enabled ? 'Turn off HTTPS' : 'Turn on HTTPS'}
				/>
			}
		>
			{https.enabled && (
				<div className="flex flex-wrap items-center gap-x-3">
					<PortField
						theme={theme}
						port={https.port}
						onCommit={(port) => void change({ port })}
						ariaLabel="HTTPS port"
					/>
					{url && (
						<button
							type="button"
							onClick={() => {
								void safeClipboardWrite(httpsCertificateUrl(url)).then((ok) => {
									if (ok) flashCopiedToClipboard(undefined, 'Certificate link copied');
								});
							}}
							className="mt-2 text-xs hover:underline whitespace-nowrap focus-ring rounded"
							style={{ color: theme.colors.accent }}
							title={`Open it on a device to trust this certificate. SHA-256: ${https.fingerprint}`}
						>
							Copy certificate link
						</button>
					)}
				</div>
			)}
			{shownError && (
				<div
					role="alert"
					className="mt-2 text-xs select-text"
					style={{ color: theme.colors.error }}
				>
					{shownError}
				</div>
			)}
		</RemoteControlRow>
	);
});
