/**
 * Child process entry for a Dataview query worker (`query-runner.ts`). One worker serves one vault root.
 *
 * A process, not a worker thread: its mirror grows with the vault, and a thread's heap shares main's 4 GB
 * (see `worker-isolation.ts`).
 *
 * Nothing here, or reachable from here, may import `electron` (see `query-worker-host.ts`).
 */

import { createQueryWorkerHost } from './query-worker-host';
import type { QueryWorkerRequest } from './query-worker-protocol';

const send = process.send?.bind(process);
if (!send) {
	throw new Error('dataview-query-worker must be started by DataviewQueryRunner');
}

// The callback takes a failed send (main is gone); `disconnect` ends this process.
const handle = createQueryWorkerHost((response) => send(response, () => undefined));
process.on('message', (request: QueryWorkerRequest) => handle(request));
// The app quit or crashed: nobody is left to answer.
process.once('disconnect', () => process.exit(0));
