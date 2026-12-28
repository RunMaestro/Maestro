import { ipcMain } from 'electron';
import { withIpcErrorLogging, createHandlerOpts } from '../../utils/ipcHandler';
import { MaestroCliManager } from '../../maestro-cli-manager';

const LOG_CONTEXT = '[MaestroCLI]';

const handlerOpts = createHandlerOpts(LOG_CONTEXT);

export function registerMaestroCliHandlers(maestroCliManager: MaestroCliManager): void {
	ipcMain.handle(
		'maestroCli:checkStatus',
		withIpcErrorLogging(handlerOpts('checkStatus'), async () => maestroCliManager.checkStatus())
	);

	ipcMain.handle(
		'maestroCli:installOrUpdate',
		withIpcErrorLogging(handlerOpts('installOrUpdate'), async () =>
			maestroCliManager.installOrUpdate()
		)
	);
}
