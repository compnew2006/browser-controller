import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { ExtensionBridge } from '../mcp-server/src/bridge.js';
import {
  createUserControlMirror,
  dispatchUserControl,
  forwardUserControlToSession,
  ipcEventOf,
  parseUserControlIpcEvent,
  userControlLogLine,
  type UserControlAck,
  type UserControlEvent,
} from '../mcp-server/src/bridge-user-control.js';
import { composeUserControlHandler } from '../mcp-server/src/daemon-bridge.js';
import { authenticatedHelloAck, sendAuthInit, testBridgeCredentials } from './helpers/bridge-auth.js';
import { freePort } from './helpers/free-port.js';

const started = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'userControl',
  phase: 'started',
  takeoverId: 't-1',
  epoch: 3,
  tabId: 7,
  sessionId: 's-owner',
  taskId: null,
  startedAt: 1_000,
  finishedAt: null,
  ...over,
});
const finished = (over: Record<string, unknown> = {}): Record<string, unknown> =>
  started({ phase: 'finished', finishedAt: 2_000, ...over });

const EVENT: UserControlEvent = {
  phase: 'started', takeoverId: 't-1', epoch: 3, tabId: 7,
  sessionId: 's-owner', taskId: null, startedAt: 1_000, finishedAt: null,
};

/** Dispatch one frame and wait for its ack (dispatch is async through the handler). */
async function dispatch(
  frame: unknown,
  handler: ((event: UserControlEvent) => void | Promise<unknown>) | null,
): Promise<{ routed: boolean; acks: UserControlAck[] }> {
  const acks: UserControlAck[] = [];
  const routed = dispatchUserControl(frame, handler, (ack) => acks.push(ack));
  await vi.waitFor(() => expect(acks.length).toBeGreaterThan(0), { timeout: 1_000 }).catch(() => undefined);
  await new Promise((r) => setTimeout(r, 10));
  return { routed, acks };
}

describe('dispatchUserControl validation and ack', () => {
  it('routes a valid started frame to the handler and acks ok:true exactly', async () => {
    const seen: UserControlEvent[] = [];
    const { routed, acks } = await dispatch(started(), (event) => { seen.push(event); });
    expect(routed).toBe(true);
    expect(seen).toEqual([EVENT]);
    expect(acks).toEqual([{ takeoverId: 't-1', phase: 'started', ok: true }]);
  });

  it('keeps a taskId and a finishedAt when the frame carries them', async () => {
    const seen: UserControlEvent[] = [];
    const { acks } = await dispatch(finished({ taskId: 'task-9' }), (event) => { seen.push(event); });
    expect(seen).toEqual([{ ...EVENT, phase: 'finished', taskId: 'task-9', finishedAt: 2_000 }]);
    expect(acks).toEqual([{ takeoverId: 't-1', phase: 'finished', ok: true }]);
  });

  it('acks ok:false and never calls the handler for malformed frames', async () => {
    const malformed: Array<Record<string, unknown>> = [
      started({ sessionId: '' }),
      started({ sessionId: 42 }),
      started({ epoch: 0 }),
      started({ epoch: 1.5 }),
      started({ tabId: -1 }),
      started({ tabId: 7.5 }),
      started({ taskId: 42 }),
      started({ taskId: '' }),
      started({ startedAt: 'now' }),
      started({ startedAt: Number.NaN }),
      started({ finishedAt: 'later' }),
      started({ finishedAt: 2_000 }),
      started({ surprise: true }),
      (() => { const f = started(); delete f.sessionId; return f; })(),
      (() => { const f = started(); delete f.taskId; return f; })(),
    ];
    for (const frame of malformed) {
      const handler = vi.fn();
      const { routed, acks } = await dispatch(frame, handler);
      expect(routed, JSON.stringify(frame)).toBe(true);
      expect(handler, JSON.stringify(frame)).not.toHaveBeenCalled();
      expect(acks, JSON.stringify(frame)).toEqual([{ takeoverId: 't-1', phase: 'started', ok: false }]);
    }
  });

  it('drops frames with no usable takeoverId/phase without acking or crashing', async () => {
    for (const frame of [
      started({ takeoverId: '' }),
      started({ takeoverId: 42 }),
      started({ phase: 'paused' }),
      { type: 'userControl' },
      null,
      'userControl',
    ]) {
      const handler = vi.fn();
      const acks: UserControlAck[] = [];
      expect(dispatchUserControl(frame, handler, (ack) => acks.push(ack))).toBe(frame !== null && typeof frame === 'object');
      await new Promise((r) => setTimeout(r, 5));
      expect(handler).not.toHaveBeenCalled();
      expect(acks).toEqual([]);
    }
  });

  it('is not a userControl frame: returns false so the bridge keeps dispatching', () => {
    expect(dispatchUserControl({ type: 'pong' }, null, () => undefined)).toBe(false);
    expect(dispatchUserControl({ id: '1', success: true }, null, () => undefined)).toBe(false);
  });

  it('acks ok:false when there is no handler, so the extension keeps the frame queued', async () => {
    const { acks } = await dispatch(started(), null);
    expect(acks).toEqual([{ takeoverId: 't-1', phase: 'started', ok: false }]);
  });

  it('acks ok:false when the handler rejects, so the frame is resent on reconnect', async () => {
    const { acks } = await dispatch(started(), () => Promise.reject(new Error('store unavailable')));
    expect(acks).toEqual([{ takeoverId: 't-1', phase: 'started', ok: false }]);
  });
});

describe('user-control mirror (daemon composition)', () => {
  it('tolerates a duplicate started: acked ok, forwarded once, recorded active', async () => {
    const forwarded: UserControlEvent[] = [];
    const handler = composeUserControlHandler((event) => { forwarded.push(event); });
    expect((await dispatch(started(), handler)).acks).toEqual([{ takeoverId: 't-1', phase: 'started', ok: true }]);
    expect((await dispatch(started(), handler)).acks).toEqual([{ takeoverId: 't-1', phase: 'started', ok: true }]);
    expect(forwarded).toEqual([EVENT]);
  });

  it('tolerates finished-without-started and a duplicate finished', async () => {
    const forwarded: UserControlEvent[] = [];
    const handler = composeUserControlHandler((event) => { forwarded.push(event); });
    expect((await dispatch(finished(), handler)).acks).toEqual([{ takeoverId: 't-1', phase: 'finished', ok: true }]);
    expect((await dispatch(finished(), handler)).acks).toEqual([{ takeoverId: 't-1', phase: 'finished', ok: true }]);
    expect(forwarded.map((e) => e.phase)).toEqual(['finished']);
  });

  it('a started arriving after its finished is acked but never resurrects the takeover', async () => {
    const forwarded: UserControlEvent[] = [];
    const handler = composeUserControlHandler((event) => { forwarded.push(event); });
    await dispatch(finished(), handler);
    expect((await dispatch(started(), handler)).acks).toEqual([{ takeoverId: 't-1', phase: 'started', ok: true }]);
    expect(forwarded.map((e) => e.phase)).toEqual(['finished']);
  });

  it('a failed downstream is not marked seen: the resent frame is forwarded and then acked', async () => {
    const forwarded: UserControlEvent[] = [];
    let fail = true;
    const handler = composeUserControlHandler((event) => {
      if (fail) throw new Error('ipc write failed');
      forwarded.push(event);
    });
    expect((await dispatch(started(), handler)).acks).toEqual([{ takeoverId: 't-1', phase: 'started', ok: false }]);
    fail = false;
    expect((await dispatch(started(), handler)).acks).toEqual([{ takeoverId: 't-1', phase: 'started', ok: true }]);
    expect(forwarded).toEqual([EVENT]);
  });

  it('records active takeovers and forgets them on finished', async () => {
    const mirror = createUserControlMirror(() => undefined);
    await mirror.handle(EVENT);
    expect(mirror.activeTakeovers()).toEqual([EVENT]);
    await mirror.handle({ ...EVENT, phase: 'finished', finishedAt: 2_000 });
    expect(mirror.activeTakeovers()).toEqual([]);
  });
});

describe('owning-session IPC event', () => {
  it('builds the IPC event, omitting taskId when there is no task', () => {
    expect(ipcEventOf(EVENT)).toEqual({ kind: 'userControl', phase: 'started', tabId: 7, takeoverId: 't-1' });
    expect(ipcEventOf({ ...EVENT, taskId: 'task-9' })).toEqual({
      kind: 'userControl', phase: 'started', tabId: 7, takeoverId: 't-1', taskId: 'task-9',
    });
  });

  it('sends only to the owning live session', () => {
    const owner = { sessionId: 's-owner', socket: { destroyed: false } };
    const other = { sessionId: 's-other', socket: { destroyed: false } };
    const sent: Array<[unknown, unknown]> = [];
    const delivered = forwardUserControlToSession([other, owner], EVENT, (client, msg) => sent.push([client, msg]));
    expect(delivered).toBe(true);
    expect(sent).toEqual([[owner, ipcEventOf(EVENT)]]);
  });

  it('sends nowhere when the owning session is gone or its socket is destroyed', () => {
    const send = vi.fn();
    expect(forwardUserControlToSession([{ sessionId: 's-other', socket: { destroyed: false } }], EVENT, send)).toBe(false);
    expect(forwardUserControlToSession([{ sessionId: 's-owner', socket: { destroyed: true } }], EVENT, send)).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('parses the IPC event on the client side and rejects malformed ones', () => {
    expect(parseUserControlIpcEvent(ipcEventOf(EVENT))).toEqual(ipcEventOf(EVENT));
    expect(parseUserControlIpcEvent({ kind: 'userControl', phase: 'paused', tabId: 7, takeoverId: 't-1' })).toBeNull();
    expect(parseUserControlIpcEvent({ kind: 'userControl', phase: 'started', tabId: '7', takeoverId: 't-1' })).toBeNull();
    expect(parseUserControlIpcEvent({ kind: 'result', id: '1' })).toBeNull();
    expect(parseUserControlIpcEvent(null)).toBeNull();
  });

  it('the client log line names the wait flow on started and the snapshot on finished', () => {
    expect(userControlLogLine(ipcEventOf(EVENT))).toContain('user-done');
    expect(userControlLogLine({ ...ipcEventOf(EVENT), phase: 'finished' })).toContain('fresh snapshot');
  });
});

describe('userControl over the bridge WebSocket', () => {
  const bridges: ExtensionBridge[] = [];
  const clients: WebSocket[] = [];
  afterEach(async () => {
    clients.forEach((c) => { try { c.close(); } catch { /* already closed */ } });
    clients.length = 0;
    bridges.forEach((b) => b.stop());
    bridges.length = 0;
    await new Promise((r) => setTimeout(r, 50));
  });

  async function connect(
    handler: ((event: UserControlEvent) => void | Promise<unknown>) | null,
    onReady?: () => void,
  ) {
    const port = await freePort();
    const bridge = new ExtensionBridge({ port, pingIntervalMs: 60_000, ...testBridgeCredentials() });
    if (handler) bridge.setUserControlHandler(handler);
    if (onReady) bridge.setExtensionReadyHandler(onReady);
    bridges.push(bridge);
    await bridge.start();
    const frames: Array<Record<string, unknown>> = [];
    const client = new WebSocket(`ws://localhost:${port}`);
    clients.push(client);
    client.on('message', (data) => {
      const msg = JSON.parse(data.toString()) as Record<string, unknown>;
      frames.push(msg);
      if (msg.type === 'hello') client.send(authenticatedHelloAck(msg));
    });
    await new Promise<void>((resolve, reject) => {
      client.on('open', resolve);
      client.on('error', reject);
    });
    sendAuthInit(client);
    await new Promise((r) => setTimeout(r, 50));
    return { client, frames };
  }

  async function waitForAck(frames: Array<Record<string, unknown>>, phase: string, count = 1) {
    await vi.waitFor(
      () => expect(frames.filter((f) => f.type === 'userControlAck' && f.phase === phase)).toHaveLength(count),
      { timeout: 5_000 },
    );
    return frames.filter((f) => f.type === 'userControlAck' && f.phase === phase);
  }

  it('acks ok:true on the wire once the composed handler recorded the event; duplicates ack without re-forwarding', async () => {
    const forwarded: UserControlEvent[] = [];
    const { client, frames } = await connect(composeUserControlHandler((event) => { forwarded.push(event); }));
    client.send(JSON.stringify(started()));
    expect(await waitForAck(frames, 'started')).toEqual([
      { type: 'userControlAck', takeoverId: 't-1', phase: 'started', ok: true },
    ]);
    client.send(JSON.stringify(started()));
    const acks = await waitForAck(frames, 'started', 2);
    expect(acks[1]).toEqual({ type: 'userControlAck', takeoverId: 't-1', phase: 'started', ok: true });
    expect(forwarded).toEqual([{ ...EVENT, browserId: 'default' }]);
    client.send(JSON.stringify(finished()));
    expect(await waitForAck(frames, 'finished')).toEqual([
      { type: 'userControlAck', takeoverId: 't-1', phase: 'finished', ok: true },
    ]);
    expect(forwarded.map((e) => e.phase)).toEqual(['started', 'finished']);
  });

  it('calls the extension-ready handler once the helloAck proves adoption completed', async () => {
    let ready = 0;
    await connect(null, () => { ready += 1; });
    await vi.waitFor(() => expect(ready).toBe(1), { timeout: 5_000 });
  });

  it('acks ok:false on the wire for a malformed frame and stays alive for the next one', async () => {
    const forwarded: UserControlEvent[] = [];
    const { client, frames } = await connect(composeUserControlHandler((event) => { forwarded.push(event); }));
    client.send(JSON.stringify(started({ epoch: 0 })));
    expect(await waitForAck(frames, 'started')).toEqual([
      { type: 'userControlAck', takeoverId: 't-1', phase: 'started', ok: false },
    ]);
    expect(forwarded).toEqual([]);
    client.send(JSON.stringify(started()));
    const acks = await waitForAck(frames, 'started', 2);
    expect(acks[1].ok).toBe(true);
    expect(forwarded).toEqual([{ ...EVENT, browserId: 'default' }]);
  });
});
