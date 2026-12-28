/** Who gets a modal's answer, once and only once. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createAgentModalController,
	type AgentModalController,
	type OpenRequest,
} from '../../../main/agent-modals/controller';
import { AGENT_MODALS_CHANGED_CHANNEL } from '../../../shared/agentModal';

const FORM = [{ kind: 'field', name: 'a', type: 'text' }] as const;
const REPORT = [{ kind: 'text', content: 'Hi' }] as const;
const alive = () => true;

let controller: AgentModalController;
let broadcast: ReturnType<typeof vi.fn>;
let setDocument: ReturnType<typeof vi.fn>;
let releaseDocument: ReturnType<typeof vi.fn>;

function openModal(over: Partial<OpenRequest> & { blocks?: unknown; html?: string } = {}) {
	const { blocks = over.html ? undefined : FORM, html, ...rest } = over;
	return controller.open({
		action: 'open',
		id: 'm',
		content: { title: 'T', ...(html ? { html } : { blocks }) },
		agentId: 'agent-1',
		tabId: 'tab-1',
		background: false,
		...rest,
	} as OpenRequest);
}

beforeEach(() => {
	vi.useFakeTimers();
	broadcast = vi.fn();
	setDocument = vi.fn().mockReturnValueOnce(1).mockReturnValue(2);
	releaseDocument = vi.fn();
	controller = createAgentModalController({
		broadcast,
		agentName: (id) => (id === 'agent-1' ? 'Release Bot' : undefined),
		setDocument,
		releaseDocument,
	});
});
afterEach(() => vi.useRealTimers());

const submit = { kind: 'submit', action: 'go', values: { a: 'x' } } as const;

describe('opening', () => {
	it('names the agent itself, and drops an id that names none', () => {
		expect(openModal()).toMatchObject({ agentName: 'Release Bot', tabId: 'tab-1' });
		const stranger = openModal({ id: 'n', agentId: 'made-up' });
		expect(stranger.agentName).toBeUndefined();
		expect(stranger.agentId).toBeUndefined();
		expect(stranger.tabId).toBeUndefined();
	});

	it('lets an agent replace its own modal and no one else', () => {
		openModal();
		expect(() => openModal({ agentId: 'other' })).toThrow(/in use by Release Bot/);
		openModal({ blocks: REPORT });
		expect(controller.list()).toHaveLength(1);
	});

	it('stops at a sane number of open modals', () => {
		for (let i = 0; i < 20; i++) openModal({ id: `m${i}` });
		expect(() => openModal({ id: 'one-more' })).toThrow(/already open/);
	});

	it('gives an updated page a new revision, and frees it at the end', () => {
		expect(openModal({ html: '<p>1</p>' }).htmlRevision).toBe(1);
		expect(controller.update('m', { data: { n: 1 } } as never).htmlRevision).toBe(1);
		expect(controller.update('m', { html: '<p>2</p>' } as never).htmlRevision).toBe(2);
		controller.close('m');
		expect(releaseDocument).toHaveBeenCalledWith('m');
	});
});

describe('answering', () => {
	it('hands the answer to the CLI that waits, and not to the tab too', async () => {
		openModal();
		const waiting = controller.wait('m', 20_000, alive);
		expect(await controller.respond('m', submit)).toEqual({ success: true });
		expect(await waiting).toMatchObject({ status: 'submitted', action: 'go', values: { a: 'x' } });
		expect(broadcast).toHaveBeenLastCalledWith(AGENT_MODALS_CHANGED_CHANNEL, []);
	});

	it('sends it to the tab at once when nobody waits', async () => {
		openModal();
		const { deliver } = await controller.respond('m', submit);
		expect(deliver).toMatchObject({ agentId: 'agent-1', tabId: 'tab-1' });
		expect(deliver?.message).toContain('"a": "x"');
	});

	it('sends it to the tab when the waiting CLI is gone', async () => {
		openModal();
		void controller.wait('m', 20_000, () => false);
		const responding = controller.respond('m', submit);
		await vi.runAllTimersAsync();
		expect((await responding).deliver?.tabId).toBe('tab-1');
	});

	it('holds it for a CLI that is between two waits', async () => {
		openModal();
		const slice = controller.wait('m', 1000, alive);
		await vi.advanceTimersByTimeAsync(1000);
		expect((await slice)?.status).toBe('open');
		const responding = controller.respond('m', submit);
		await vi.advanceTimersByTimeAsync(200);
		expect((await controller.wait('m', 1000, alive))?.status).toBe('submitted');
		await vi.runAllTimersAsync();
		expect((await responding).deliver).toBeUndefined();
	});

	it('takes the first answer only', async () => {
		openModal();
		await controller.respond('m', submit);
		expect((await controller.respond('m', { kind: 'dismiss' })).success).toBe(false);
		expect(controller.get('m')?.status).toBe('submitted');
	});

	it('sends no message for a dismissal or a finished report', async () => {
		openModal();
		expect(await controller.respond('m', { kind: 'dismiss' })).toEqual({ success: true });
		expect(controller.get('m')?.status).toBe('dismissed');
		openModal({ id: 'r', blocks: REPORT });
		expect(await controller.respond('r', { kind: 'dismiss' })).toEqual({ success: true });
		expect(controller.get('r')?.status).toBe('submitted');
	});

	it('keeps an answer for a day', async () => {
		openModal({ tabId: undefined });
		await controller.respond('m', submit);
		expect(controller.collect('m')?.values).toEqual({ a: 'x' });
		vi.advanceTimersByTime(25 * 60 * 60 * 1000);
		openModal({ id: 'n' });
		controller.close('n');
		expect(controller.collect('m')).toBeUndefined();
	});
});

describe('reopening', () => {
	const dismiss = { kind: 'dismiss' } as const;

	it('lists the ended ones newest first, without their content', async () => {
		openModal();
		await controller.respond('m', dismiss);
		vi.advanceTimersByTime(1000);
		openModal({ id: 'r', blocks: REPORT });
		await controller.respond('r', dismiss);
		openModal({ id: 'still-open' });
		expect(controller.recent()).toMatchObject([
			{ id: 'r', status: 'submitted', asks: false },
			{ id: 'm', status: 'dismissed', asks: true },
		]);
		expect(controller.recent()[0]).not.toHaveProperty('blocks');
	});

	it('brings a dismissed form back, and sends its answer to the tab', async () => {
		openModal();
		await controller.respond('m', dismiss);
		expect(controller.reopen('m', true)).toMatchObject({ status: 'open', background: true });
		expect(controller.recent()).toEqual([]);
		const { deliver } = await controller.respond('m', submit);
		expect(deliver?.message).toContain('I answered your modal');
	});

	it('keeps the first answer when the user only looks at it again', async () => {
		openModal();
		await controller.respond('m', submit);
		expect(controller.reopen('m', true)).toMatchObject({ previousValues: { a: 'x' } });
		expect(await controller.respond('m', dismiss)).toEqual({ success: true });
		expect(controller.get('m')).toMatchObject({
			status: 'submitted',
			action: 'go',
			values: { a: 'x' },
		});
	});

	it('never carries an answer over to a question the agent changed', async () => {
		const reopenAnswered = async () => {
			openModal();
			await controller.respond('m', submit);
			controller.reopen('m', true);
		};
		await reopenAnswered();
		const changed = controller.update('m', { title: 'Delete it all?' } as never);
		expect(changed).not.toHaveProperty('previousValues');
		await controller.respond('m', dismiss);
		expect(controller.get('m')?.status).toBe('dismissed');
		expect(controller.get('m')?.values).toBeUndefined();

		await reopenAnswered();
		controller.update('m', { data: { n: 1 } } as never);
		const closed = controller.close('m');
		expect(closed.status).toBe('closed');
		expect(closed.values).toBeUndefined();

		await reopenAnswered();
		controller.update('m', { size: 'lg' } as never);
		expect(controller.close('m')).toMatchObject({ status: 'submitted', values: { a: 'x' } });
	});

	it('says so when the answer changed', async () => {
		openModal();
		await controller.respond('m', submit);
		controller.reopen('m', true);
		const { deliver } = await controller.respond('m', { ...submit, values: { a: 'y' } });
		expect(deliver?.message).toContain('I changed my answer to your modal');
		expect(deliver?.message).toContain('"a": "y"');
	});

	it('serves the last page of an HTML modal again', async () => {
		openModal({ html: '<p>1</p>' });
		controller.update('m', { html: '<p>2</p>' } as never);
		await controller.respond('m', dismiss);
		controller.reopen('m', true);
		expect(setDocument).toHaveBeenLastCalledWith('m', '<p>2</p>');
	});

	it('leaves an open one alone, and refuses one it no longer has', () => {
		const modal = openModal();
		expect(controller.reopen('m', true)).toBe(modal);
		expect(() => controller.reopen('gone', true)).toThrow(/No modal called/);
	});
});
