/**
 * Tab lifecycle IPC handlers.
 *
 * Main has no positive tab-close signal of its own: even a web/CLI `close_tab`
 * is forwarded to the renderer for execution (`remote:closeTab`), so tab state
 * only ever lives in the renderer. This is the one channel that reports it back,
 * so main-process subsystems holding a tab-scoped promise can retire it.
 *
 * Today the only consumer is the dispatch-callback registry: a callback armed
 * against a tab that the user then closes would otherwise sit armed until its
 * timeout and wake the caller with a bogus `timeout` up to an hour later (W1).
 * It also hears when Agent Resilience holds a tab's failed turn for a retry, so
 * a callback waits for the resend instead of reporting the first refusal, and a
 * Federation client's resend of a message that retry holds is refused
 * (`isAiTabRetryPending()`).
 *
 * The mode of an ACP Agent tab is here too. Main holds it, because it is state of the
 * tab's live session.
 */

import { ipcMain } from 'electron';
import { getDispatchCallbackRegistry } from '../../dispatch-callbacks';
import { forgetAiTabRetryState, noteAiTabRetryPending } from '../../utils/ai-tab-retry-state';
import { ompRpcSessionManager } from '../../process-manager/spawners/OmpRpcSessionManager';
import { warmAcpSessionManager } from '../../process-manager/spawners/WarmAcpSessionManager';
import { ompWorkbenchRuntime } from '../../omp-workbench/OmpWorkbenchRuntime';
import { changeAcpTabMode, readAcpTabMode } from '../../agents/acp-tab-mode';
import { createHandlerOpts, withIpcErrorLogging } from '../../utils/ipcHandler';
import { ACP_MODE_CHANGED_CHANNEL } from '../../../shared/acp/capabilities';
import { logger } from '../../utils/logger';
import type { SafeSendFn } from '../../utils/safe-send';

const LOG_CONTEXT = '[IPC:Tabs]';
const handlerOpts = createHandlerOpts(LOG_CONTEXT);

export function registerTabsHandlers({ safeSend }: { safeSend: SafeSendFn }): void {
	// Fire-and-forget: the renderer has already removed the tab, and nothing it
	// does next depends on the answer.
	ipcMain.on('tabs:aiTabClosed', (_event, agentId: unknown, tabId: unknown) => {
		if (typeof agentId !== 'string' || typeof tabId !== 'string' || !agentId || !tabId) {
			logger.warn(`Ignoring malformed tabs:aiTabClosed notification`, LOG_CONTEXT);
			return;
		}
		forgetAiTabRetryState(agentId, tabId);
		void ompRpcSessionManager.closeTab(tabId).catch(() => undefined);
		void warmAcpSessionManager.closeTab(tabId).catch(() => undefined);
		ompWorkbenchRuntime.clearTab(agentId, tabId);
		const cancelled = getDispatchCallbackRegistry()?.cancelForTab(agentId, tabId) ?? 0;
		if (cancelled > 0) {
			logger.info(
				`Tab ${tabId} closed - cancelled ${cancelled} armed dispatch callback(s)`,
				LOG_CONTEXT
			);
		}
	});

	// Fire-and-forget, same as above: `pending` while Agent Resilience holds a
	// retry of this tab's failed turn, false once that retry is gone.
	ipcMain.on(
		'tabs:aiTabRetryState',
		(event, agentId: unknown, tabId: unknown, pending: unknown) => {
			if (
				typeof agentId !== 'string' ||
				typeof tabId !== 'string' ||
				!agentId ||
				!tabId ||
				typeof pending !== 'boolean'
			) {
				logger.warn(`Ignoring malformed tabs:aiTabRetryState notification`, LOG_CONTEXT);
				return;
			}
			// The renderer that holds the retry: a reload or crash of it ends its claims.
			noteAiTabRetryPending(agentId, tabId, pending, event?.sender);
			getDispatchCallbackRegistry()?.noteRetryState(agentId, tabId, pending);
		}
	);

	ipcMain.handle(
		'tabs:getAcpMode',
		withIpcErrorLogging(handlerOpts('getAcpMode'), async (agentId: string, tabId: string) =>
			readAcpTabMode(agentId, tabId)
		)
	);
	ipcMain.handle(
		'tabs:setAcpMode',
		withIpcErrorLogging(
			handlerOpts('setAcpMode'),
			async (agentId: string, tabId: string, modeId: string) =>
				changeAcpTabMode(agentId, tabId, modeId)
		)
	);
	// The picker, the CLI and the agent itself can all change it, so every client is told.
	warmAcpSessionManager.onTabMode = (change) => safeSend(ACP_MODE_CHANGED_CHANNEL, change);

	logger.info('Tabs IPC handlers registered', LOG_CONTEXT);
}
