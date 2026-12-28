import type { AutoRunRemoteResult } from './autoRunRemote';

/**
 * What a web client asks of a wizard that runs in the desktop. The wizard's conversation and its
 * agent process live in the desktop renderer, so a browser never runs these itself.
 */
export type WizardRemoteAction =
	| { action: 'send'; content: string; images?: string[] }
	| { action: 'stop' | 'exit' | 'generate' | 'retry' | 'clear-error' }
	| { action: 'complete'; startAutoRun: boolean }
	| { action: 'show-thinking' | 'crew'; enabled: boolean };

export type WizardRemoteResult = AutoRunRemoteResult;

export type ControlWizardCallback = (
	sessionId: string,
	tabId: string,
	action: WizardRemoteAction
) => Promise<WizardRemoteResult>;

/** Rebuild an action from the wire, or null for anything that is not one. */
export function parseWizardRemoteAction(value: unknown): WizardRemoteAction | null {
	if (!value || typeof value !== 'object') return null;
	const { action, content, images, startAutoRun, enabled } = value as Record<string, unknown>;
	switch (action) {
		case 'send': {
			if (typeof content !== 'string') return null;
			if (images === undefined || images === null) return { action, content };
			if (!Array.isArray(images) || images.some((image) => typeof image !== 'string')) return null;
			return { action, content, images: images as string[] };
		}
		case 'stop':
		case 'exit':
		case 'generate':
		case 'retry':
		case 'clear-error':
			return { action };
		case 'complete':
			return { action, startAutoRun: startAutoRun === true };
		case 'show-thinking':
		case 'crew':
			return typeof enabled === 'boolean' ? { action, enabled } : null;
		default:
			return null;
	}
}
