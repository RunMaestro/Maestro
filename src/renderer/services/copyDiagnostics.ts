import { formatAppDiagnostics, type AppDiagnostics } from '../../shared/appDiagnostics';
import { safeClipboardWrite } from '../utils/clipboard';
import { flashCopiedToClipboard } from '../utils/flashCopiedToClipboard';

/**
 * Copy the app's version, commit, OS and architecture for a bug report (About
 * Maestro's version plate). `builtWith` is what this client was compiled with:
 * it is what gets copied when the app cannot be asked (a browser client on an
 * older host). Resolves false when the clipboard refused the write.
 */
export async function copyAppDiagnostics(
	builtWith: Pick<AppDiagnostics, 'version' | 'commitHash'>
): Promise<boolean> {
	let info: Partial<AppDiagnostics> = builtWith;
	try {
		info = await window.maestro.app.getDiagnostics();
	} catch {
		// The host has no such channel: the version and commit still go out.
	}
	const text = formatAppDiagnostics(info);
	const copied = await safeClipboardWrite(text);
	if (copied) flashCopiedToClipboard(text);
	return copied;
}
