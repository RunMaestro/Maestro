// `auto-run-queue` - read and manage the document Auto Runs stacked behind an
// agent's current run with `auto-run --queue`. With no action it lists the
// queue (every agent's queue when no --agent is given); --remove, --clear and
// --resume change it and print the queue as it stands afterwards.

import { withMaestroClient } from '../services/maestro-client';
import { errorFrameMessage, failCommand, resolveAgentOrFail } from '../services/session-command';
import { formatRelativeTime } from '../../shared/formatters';
import { queuedAutoRunDocumentNames, type AutoRunQueueSnapshot } from '../../shared/autoRunQueue';

interface AutoRunQueueOptions {
	agent?: string;
	remove?: string;
	clear?: boolean;
	resume?: boolean;
	json?: boolean;
}

interface AutoRunQueueReply {
	success: boolean;
	error?: string;
	queue?: AutoRunQueueSnapshot;
	queues?: AutoRunQueueSnapshot[];
	removed?: string;
	cleared?: number;
	started?: boolean;
}

type QueueAction = 'list' | 'remove' | 'clear' | 'resume';

export async function autoRunQueue(options: AutoRunQueueOptions): Promise<void> {
	const actions: QueueAction[] = [
		...(options.remove !== undefined ? (['remove'] as const) : []),
		...(options.clear ? (['clear'] as const) : []),
		...(options.resume ? (['resume'] as const) : []),
	];
	if (actions.length > 1) {
		failCommand('Pass only one of --remove, --clear, --resume', options.json);
	}
	const action: QueueAction = actions[0] ?? 'list';
	if (action !== 'list' && !options.agent) {
		failCommand(`--${action} needs --agent <id>`, options.json);
	}
	const sessionId = options.agent ? resolveAgentOrFail(options.agent, options.json) : undefined;

	let reply: AutoRunQueueReply;
	try {
		reply = await withMaestroClient((client) =>
			client.sendCommand<AutoRunQueueReply>(
				{
					type: 'auto_run_queue',
					action,
					...(sessionId && { sessionId }),
					...(action === 'remove' && { queueId: options.remove }),
				},
				'auto_run_queue_result'
			)
		);
	} catch (error) {
		failCommand(error instanceof Error ? error.message : String(error), options.json);
	}
	const frameError = errorFrameMessage(reply);
	if (frameError) failCommand(frameError, options.json);

	if (options.json) {
		console.log(JSON.stringify(reply));
		if (!reply.success) process.exit(1);
		return;
	}
	if (!reply.success) failCommand(reply.error || 'Command failed');

	if (action === 'remove') console.log(`Removed queued Auto Run ${reply.removed}.`);
	if (action === 'clear') {
		console.log(`Cleared ${reply.cleared} queued Auto Run${reply.cleared === 1 ? '' : 's'}.`);
	}
	if (action === 'resume') {
		console.log(
			reply.started
				? 'Queue resumed: the next Auto Run is starting.'
				: 'Queue resumed: the next Auto Run starts when the current one finishes.'
		);
	}

	const queues = reply.queues ?? (reply.queue ? [reply.queue] : []);
	const withItems = queues.filter((queue) => queue.items.length > 0);
	if (withItems.length === 0) {
		console.log(
			sessionId ? `No Auto Runs queued for ${sessionId}.` : 'No Auto Runs queued on any agent.'
		);
		return;
	}
	for (const queue of withItems) printQueue(queue);
}

function printQueue(queue: AutoRunQueueSnapshot): void {
	const state = queue.held
		? queue.holdReason === 'stopped'
			? 'HELD (the run ahead was stopped)'
			: 'HELD (the next run failed to start)'
		: queue.running
			? 'waiting for the current Auto Run'
			: 'agent idle';
	console.log(`${queue.agentId}: ${queue.items.length} queued, ${state}`);
	if (queue.lastError) console.log(`  Last error: ${queue.lastError}`);
	queue.items.forEach((item, index) => {
		const loop = item.config.loopEnabled
			? item.config.maxLoops
				? `, loop x${item.config.maxLoops}`
				: ', loop'
			: '';
		const model = item.config.model ? `, model ${item.config.model}` : '';
		console.log(
			`  ${index + 1}. [${item.id}] ${queuedAutoRunDocumentNames(item).join(', ')}${loop}${model} (queued ${formatRelativeTime(item.queuedAt)})`
		);
	});
	if (queue.held || !queue.running) {
		console.log(`  Start the next run: maestro-cli auto-run-queue --resume -a ${queue.agentId}`);
	}
}
