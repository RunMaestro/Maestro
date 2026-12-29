import { memo, useCallback, useState } from 'react';
import type { Theme } from '../../types';
import {
	httpsCertificateUrl,
	type WebHttpsChange,
	type WebHttpsStatus,
} from '../../../shared/webHttps';
import { safeClipboardWrite } from '../../utils/clipboard';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import { PortField } from './PortField';

interface HttpsSectionProps {
	theme: Theme;
	https: WebHttpsStatus;
	changeHttps: (change: WebHttpsChange) => Promise<string | null>;
	/** Green used for "on" across the LIVE panel. */
	activeColor: string;
	setCopyFlash: (msg: string | null) => void;
}

/**
 * The LIVE panel's HTTPS setting: a second address for clients that refuse plain
 * HTTP, with a certificate this machine signs itself. Turning it on or off does
 * not restart the web interface.
 */
export const HttpsSection = memo(function HttpsSection({
	theme,
	https,
	changeHttps,
	activeColor,
	setCopyFlash,
}: HttpsSectionProps) {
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
		<div>
			<div className="flex items-center justify-between gap-2">
				<div>
					<div className="text-2xs uppercase font-bold" style={{ color: theme.colors.textDim }}>
						HTTPS
					</div>
					<div className="text-3xs mt-0.5" style={{ color: theme.colors.textDim, opacity: 0.7 }}>
						For apps that refuse plain HTTP. The certificate is self-signed, so browsers warn you
						the first time.
					</div>
				</div>
				<ToggleSwitch
					checked={https.enabled}
					onChange={(next) => void change({ enabled: next })}
					theme={theme}
					activeColor={activeColor}
					busy={pending}
					ariaLabel="HTTPS"
					title={https.enabled ? 'Turn off HTTPS' : 'Turn on HTTPS'}
				/>
			</div>

			{https.enabled && (
				<>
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
									if (ok) setCopyFlash('Certificate link copied!');
								});
							}}
							className="mt-1 text-3xs text-blue-400 hover:underline whitespace-nowrap"
							title={`Open it on a device to trust this certificate. SHA-256: ${https.fingerprint}`}
						>
							Copy certificate link
						</button>
					)}
				</>
			)}
			{shownError && (
				<div role="alert" className="mt-1 text-2xs" style={{ color: theme.colors.error }}>
					{shownError}
				</div>
			)}
		</div>
	);
});
