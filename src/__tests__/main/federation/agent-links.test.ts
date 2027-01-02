/**
 * Linked agents between two computers: two real services joined the way the socket joins them
 * (every frame goes through JSON), each with its own switch, agents and consult budget.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	AgentLinkService,
	type AgentLinkPort,
	type StoredAgentLink,
} from '../../../main/federation/agent-links';
import { shareableAgents } from '../../../main/federation/agent-links-runtime';
import { admitConsult } from '../../../shared/maestro-lib/agents/consult-budget';
import type { AgentLinkFrame, LinkedAgent } from '../../../shared/agentLinks';
import type { ConsultAgentParams, ConsultAgentResult } from '../../../main/web-server/types';

const CHAIN = { chainId: 'chain-under-test', depth: 1 };
const agent = (id: string, name = id): LinkedAgent => ({ id, name, toolType: 'claude-code' });

/** One computer: its service, its switch, its agents, and what ran on it. */
function computer(name: string, other: string, agents: LinkedAgent[]) {
	const link: StoredAgentLink = {
		id: `link-to-${other}`,
		computer: other,
		pairedAs: 'device',
		allowed: false,
	};
	const disk = { allowed: false, failNext: false, held: undefined as Promise<void> | undefined };
	const consult = vi.fn(
		async (params: ConsultAgentParams): Promise<ConsultAgentResult> => ({
			success: true,
			answer: `${name} says: ${params.question}`,
		})
	);
	const dispatch = vi.fn(async () => ({ success: true, tabId: `${name}-tab` }));
	const service = new AgentLinkService({
		agents: () => agents,
		stored: async () => [{ ...link }],
		// Like the stores: off counts at once, and the write may still fail.
		setAllowed: async (_id, allowed) => {
			if (!allowed) link.allowed = false;
			await disk.held;
			if (disk.failNext) {
				disk.failNext = false;
				throw new Error('disk full');
			}
			link.allowed = disk.allowed = allowed;
		},
		consult,
		dispatch,
	});
	const sent: AgentLinkFrame[] = [];
	return {
		service,
		link,
		agents,
		consult,
		dispatch,
		sent,
		saved: () => disk.allowed,
		/** Keep the next write from ending until the returned function is called. */
		holdNextSave: () => {
			let release!: () => void;
			disk.held = new Promise((resolve) => (release = resolve));
			return release;
		},
		failNextSave: () => void (disk.failNext = true),
		set: (allowed: boolean) => service.setAllowed(link.id, allowed, true),
		status: async () => (await service.list())[0].status,
		reachable: () => service.roster().map((row) => row.id),
	};
}
type Computer = ReturnType<typeof computer>;

/** Join two computers as one socket does. Answers the disconnect. */
function connect(a: Computer, b: Computer): () => void {
	const ports = new Map<Computer, AgentLinkPort>();
	const joined = { open: true };
	for (const [side, other] of [
		[a, b],
		[b, a],
	]) {
		ports.set(side, {
			computer: side.link.computer,
			allowed: () => side.link.allowed,
			send: (frame) => {
				if (!joined.open) return false;
				side.sent.push(frame);
				const wire = JSON.parse(JSON.stringify(frame));
				queueMicrotask(() => other.service.receive(other.link.id, ports.get(other)!, wire));
				return true;
			},
		});
	}
	const detach = [a, b].map((side) => side.service.attach(side.link.id, ports.get(side)!));
	return () => {
		joined.open = false;
		for (const end of detach) end();
	};
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const ask = (side: Computer, agentId: string, text = 'ready?') =>
	side.service.call({ op: 'ask', agentId, text, consultChain: CHAIN });

describe('linked agents', () => {
	let desk: Computer;
	let laptop: Computer;
	let disconnect: () => void;

	beforeEach(async () => {
		desk = computer('desk', 'Laptop', [agent('desk-1', 'Builder')]);
		laptop = computer('laptop', 'Desk', [agent('lap-1', 'Writer')]);
		disconnect = connect(desk, laptop);
		await settle();
	});

	it('shares nothing and refuses every call while both sides are off', async () => {
		expect([await desk.status(), await laptop.status()]).toEqual(['off', 'off']);
		expect([desk.reachable(), laptop.reachable()]).toEqual([[], []]);
		expect(await ask(laptop, 'desk-1')).toMatchObject({ success: false });
		expect(desk.consult).not.toHaveBeenCalled();
		expect(JSON.stringify([...desk.sent, ...laptop.sent])).not.toMatch(/desk-1|lap-1/);
	});

	it.each(['desk', 'laptop'])('opens nothing when only the %s is on', async (which) => {
		const [on, off] = which === 'desk' ? [desk, laptop] : [laptop, desk];
		await on.set(true);
		await settle();
		expect([await on.status(), await off.status()]).toEqual(['waiting', 'off']);
		expect([on.reachable(), off.reachable()]).toEqual([[], []]);
		// Not even the names of its own agents leave the side that is on.
		expect(JSON.stringify(on.sent)).not.toMatch(/desk-1|lap-1/);
	});

	it('refuses a request sent past the other side by a Maestro that ignores the rules', async () => {
		await laptop.set(true);
		await settle();
		const request = {
			type: 'agent_link_request',
			linkRequestId: 'r1',
			op: 'dispatch',
			agentId: 'desk-1',
			text: 'run this',
			consultChain: CHAIN,
		};
		const replies: AgentLinkFrame[] = [];
		const port: AgentLinkPort = {
			computer: 'Laptop',
			allowed: () => desk.link.allowed,
			send: (frame) => replies.push(frame) > 0,
		};
		desk.service.attach(desk.link.id, port);
		// It claims both sides are on. The desk's own switch decides.
		desk.service.receive(desk.link.id, port, { type: 'agent_link_state', on: true, agents: [] });
		desk.service.receive(desk.link.id, port, request);
		await settle();
		expect(desk.dispatch).not.toHaveBeenCalled();
		expect(replies.at(-1)).toMatchObject({ linkRequestId: 'r1', success: false });

		// With the switch on, a call still needs an agent of this computer and a budget to count.
		desk.link.allowed = true;
		desk.service.receive(desk.link.id, port, { ...request, agentId: 'hosted-elsewhere' });
		desk.service.receive(desk.link.id, port, { ...request, consultChain: undefined });
		await settle();
		expect(desk.dispatch).not.toHaveBeenCalled();
		desk.service.receive(desk.link.id, port, request);
		await settle();
		expect(desk.dispatch).toHaveBeenCalledTimes(1);
	});

	describe('with both sides on', () => {
		beforeEach(async () => {
			await desk.set(true);
			await laptop.set(true);
			await settle();
		});

		it('reaches every agent in both directions, in the chain the caller paid from', async () => {
			expect([await desk.status(), await laptop.status()]).toEqual(['on', 'on']);
			expect(await ask(laptop, 'desk-1')).toMatchObject({
				success: true,
				answer: 'desk says: ready?',
				targetAgentName: 'Builder',
			});
			expect(
				await desk.service.call({
					op: 'dispatch',
					agentId: 'Laptop:Writer',
					text: 'draft it',
					consultChain: CHAIN,
					fromAgentId: 'desk-1',
				})
			).toMatchObject({ success: true, tabId: 'laptop-tab' });
			expect(laptop.dispatch.mock.calls[0]).toMatchObject([
				{ agentId: 'lap-1', text: 'draft it', consultChain: CHAIN },
			]);
			// The consult tab is keyed on the pairing, not on a name the other side sent.
			const { askerKey, consultChain } = desk.consult.mock.calls[0][0];
			expect(askerKey).toContain('link-to-Laptop');
			expect(consultChain).toEqual(CHAIN);
		});

		it('includes an agent added later, and drops one that was removed', async () => {
			desk.agents.push(agent('desk-2', 'Tester'));
			desk.service.refresh();
			await settle();
			expect(laptop.reachable()).toEqual(['desk-1', 'desk-2']);
			expect(await ask(laptop, 'desk-2')).toMatchObject({ success: true });

			desk.agents.splice(0, 1);
			// Before the other side heard: the live list decides, not the one it was sent.
			expect(await ask(laptop, 'desk-1')).toMatchObject({ success: false });
			desk.service.refresh();
			await settle();
			expect(laptop.reachable()).toEqual(['desk-2']);
		});

		it('closes both directions when one side turns it off', async () => {
			await desk.set(false);
			await settle();
			expect([await desk.status(), await laptop.status()]).toEqual(['off', 'waiting']);
			expect([desk.reachable(), laptop.reachable()]).toEqual([[], []]);
			expect(await ask(desk, 'lap-1')).toMatchObject({ success: false });
		});

		it('keeps back an answer that comes after this side turned it off', async () => {
			let finish!: (result: ConsultAgentResult) => void;
			desk.consult.mockReturnValue(new Promise((resolve) => (finish = resolve)));
			const asked = ask(laptop, 'desk-1');
			await settle();
			await desk.set(false);
			finish({ success: true, answer: 'the secret plan' });
			await settle();
			expect(await asked).toMatchObject({ success: false });
			expect(JSON.stringify(desk.sent)).not.toContain('secret plan');
		});

		it('calls the computer the caller chose when two links share one agent id', async () => {
			const other = computer('other', 'Desk', [agent('lap-1', 'Writer')]);
			other.link.allowed = true;
			const port: AgentLinkPort = {
				computer: 'Other',
				allowed: () => true,
				send: (frame) => {
					const wire = JSON.parse(JSON.stringify(frame));
					// Which link it came by is this computer's business.
					expect(wire).not.toHaveProperty('linkId');
					queueMicrotask(() => other.service.receive(other.link.id, back, wire));
					return true;
				},
			};
			const back: AgentLinkPort = {
				computer: 'Desk',
				allowed: () => true,
				send: (frame) => {
					const wire = JSON.parse(JSON.stringify(frame));
					queueMicrotask(() => desk.service.receive('link-to-Other', port, wire));
					return true;
				},
			};
			desk.service.attach('link-to-Other', port);
			other.service.attach(other.link.id, back);
			await settle();
			expect(await ask(desk, 'lap-1')).toMatchObject({ success: false });
			const call = { op: 'ask' as const, agentId: 'lap-1', text: 'hi', consultChain: CHAIN };
			expect(await desk.service.call({ ...call, linkId: 'link-to-Other' })).toMatchObject({
				answer: 'other says: hi',
			});
			expect(await desk.service.call({ ...call, linkId: 'link-to-Laptop' })).toMatchObject({
				answer: 'laptop says: hi',
			});
			// Its link is gone: the call fails, and does not move to the other computer.
			expect(await desk.service.call({ ...call, linkId: 'gone' })).toMatchObject({
				success: false,
			});
		});

		it('delivers no answer that arrives here while turning off is still being saved', async () => {
			let finish!: (result: ConsultAgentResult) => void;
			desk.consult.mockReturnValue(new Promise((resolve) => (finish = resolve)));
			const asked = ask(laptop, 'desk-1');
			await settle();
			const save = laptop.holdNextSave();
			const turningOff = laptop.set(false);
			finish({ success: true, answer: 'too late' });
			await settle();
			const outcome = await asked;
			expect(outcome).toMatchObject({ success: false });
			expect(outcome).not.toHaveProperty('answer');
			expect(await desk.status()).toBe('waiting');
			save();
			await turningOff;
		});

		it('tells the other side it is off when the switch did not save, and saves it on a second try', async () => {
			desk.failNextSave();
			await expect(desk.set(false)).rejects.toThrow('disk full');
			await settle();
			expect(await laptop.status()).toBe('waiting');
			expect(desk.saved()).toBe(true);
			await desk.set(false);
			expect(desk.saved()).toBe(false);
		});

		it('fails a call whose connection closes, and forgets the other agents', async () => {
			desk.consult.mockReturnValue(new Promise(() => undefined));
			const asked = ask(laptop, 'desk-1');
			await settle();
			disconnect();
			expect(await asked).toMatchObject({ success: false, unknown: true });
			expect(laptop.reachable()).toEqual([]);
			expect(await laptop.status()).toBe('offline');
		});

		describe("a hosted agent's turn delegating back", () => {
			const dirs = ['desk', 'laptop'].map((name) =>
				fs.mkdtempSync(path.join(os.tmpdir(), `agent-links-${name}-`))
			);
			afterAll(() => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

			it('reaches the computer that sent the turn, and a loop between them ends at the budget', async () => {
				// The laptop sent this turn to desk-1, which runs on the desk. It hands work back to the
				// laptop's own agent, whose turn hands it back again, and so on.
				const limit = 3;
				let runs = 0;
				const handBack = (from: Computer, to: string, dataDir: string) =>
					(async (call: { consultChain: typeof CHAIN }) => {
						runs++;
						const admitted = admitConsult({ chain: call.consultChain, limit }, {
							dataDir,
						} as never);
						if (admitted.allowed)
							await from.service.call({
								op: 'dispatch',
								agentId: to,
								text: 'your turn',
								consultChain: admitted.chain,
							});
						return { success: true, tabId: 't' };
					}) as never;
				desk.dispatch.mockImplementation(handBack(desk, 'lap-1', dirs[0]));
				laptop.dispatch.mockImplementation(handBack(laptop, 'desk-1', dirs[1]));

				const chain = { chainId: '11111111-2222-4333-8444-555555555555', depth: 1 };
				await desk.service.call({
					op: 'dispatch',
					agentId: 'lap-1',
					text: 'your turn',
					consultChain: chain,
				});
				const chains = [...desk.dispatch.mock.calls, ...laptop.dispatch.mock.calls].map(
					([call]: any) => call.consultChain
				);
				expect(new Set(chains.map(({ chainId }) => chainId))).toEqual(new Set([chain.chainId]));
				expect(Math.max(...chains.map(({ depth }) => depth))).toBeGreaterThan(2);
				// Each computer stops at its own count of the one chain.
				expect(runs).toBeLessThanOrEqual(2 * limit + 1);
			});
		});
	});

	it('says offline, not on, for a computer that never answered', async () => {
		const quiet = computer('desk', 'Old', [agent('desk-1')]);
		await quiet.set(true);
		quiet.service.attach(quiet.link.id, {
			computer: 'Old',
			allowed: () => true,
			send: () => true,
		});
		expect(await quiet.status()).toBe('offline');
	});
});

describe('shareableAgents', () => {
	it('shares the agents that run here, and never one hosted on a third computer', () => {
		const shared = shareableAgents(
			[
				{
					id: 'here',
					name: 'Here',
					toolType: 'codex',
					peerDescription: 'Owns the API',
					groupId: 'g',
				},
				{ id: 'shell', name: 'Shell', toolType: 'terminal' },
				{
					id: 'hosted',
					name: 'Hosted',
					toolType: 'codex',
					liftedTo: { peer: 'third', agentId: 'x', at: 1 },
				},
			],
			[{ id: 'g', name: 'Hidden', hidden: true } as never],
			{}
		);
		expect(shared).toEqual([
			{
				id: 'here',
				name: 'Here',
				toolType: 'codex',
				peerDescription: 'Owns the API',
				groupHidden: true,
			},
		]);
	});
});
