/**
 * Worker thread entry for one `fs:directorySize` walk (`directory-size.ts`). It
 * walks the directory it was started with, posts the totals and ends.
 *
 * Nothing here, or reachable from here, may import `electron`.
 */

import { parentPort, workerData } from 'worker_threads';
import { walkDirectorySize, type DirectorySizeLimits } from './directory-size-walk';

const port = parentPort;
if (!port) {
	throw new Error('directory-size-worker must be started as a worker thread');
}

const { dirPath, ignorePatterns, limits } = workerData as {
	dirPath: string;
	ignorePatterns: string[];
	limits: DirectorySizeLimits;
};
port.postMessage(walkDirectorySize(dirPath, ignorePatterns, limits));
