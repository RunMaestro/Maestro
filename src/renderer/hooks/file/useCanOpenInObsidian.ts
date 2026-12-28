/**
 * Whether a file's menu offers "Open in Obsidian": a markdown file, with the Obsidian Compatibility plugin on, in
 * the desktop app. A browser client's click would open Obsidian on the host, not in front of the person.
 */

import { useDataviewEnabled } from '../../components/Markdown/components/DataviewDocumentContext';
import { isWebDesktop } from '../../utils/runtimeContext';

export function useCanOpenInObsidian(fileName: string): boolean {
	return useDataviewEnabled() && !isWebDesktop() && fileName.toLowerCase().endsWith('.md');
}
