import net from 'node:net';
import type { AddressInfo } from 'node:net';

const TICK_MS = 10;

/**
 * A TCP proxy in front of a fake bridge that can deliver the host's bytes slowly, the way an SSH
 * forward does on a slow connection: one frame arrives in many small pieces.
 */
export class SlowLink {
	/** Bytes delivered to the client per 10 ms tick. `Infinity` is full speed, 0 is a dead link. */
	bytesPerTick = Infinity;
	private readonly sockets = new Set<net.Socket>();
	private readonly timers = new Set<ReturnType<typeof setInterval>>();

	private constructor(
		private readonly server: net.Server,
		readonly port: number
	) {}

	static async start(targetPort: number): Promise<SlowLink> {
		const server = net.createServer();
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const link = new SlowLink(server, (server.address() as AddressInfo).port);
		server.on('connection', (client) => link.join(client, targetPort));
		return link;
	}

	async stop(): Promise<void> {
		for (const timer of this.timers) clearInterval(timer);
		for (const socket of this.sockets) socket.destroy();
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
	}

	private join(client: net.Socket, targetPort: number): void {
		const host = net.connect(targetPort, '127.0.0.1');
		let queued = Buffer.alloc(0);
		const timer = setInterval(() => {
			if (queued.length === 0 || this.bytesPerTick === 0) return;
			const size = Math.min(queued.length, this.bytesPerTick);
			client.write(queued.subarray(0, size));
			queued = queued.subarray(size);
		}, TICK_MS);
		this.timers.add(timer);
		host.on('data', (chunk) => {
			queued = Buffer.concat([queued, chunk]);
		});
		client.on('data', (chunk) => host.write(chunk));
		for (const [socket, peer] of [
			[client, host],
			[host, client],
		]) {
			this.sockets.add(socket);
			socket.on('error', () => peer.destroy());
			socket.on('close', () => {
				clearInterval(timer);
				peer.destroy();
			});
		}
	}
}
