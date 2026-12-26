import { beforeEach, describe, expect, it } from 'vitest';

/**
 * browser_logs (3.0): console lines from the Runtime replay, network lines from the webRequest
 * buffer, one request in full, response bodies through CDP Network. chrome.debugger is mocked:
 * Runtime.enable replays the scripted console calls to the tab's subscribers.
 */
const APP = 'https://app.test/app.js';
const TAB = 11;
const WALL = 1_700_000_000; // seconds, as CDP sends wallTime
const sent: Array<[number, string, any]> = [];
const bodies: Record<string, string> = {};
let replay: Array<[string, any]> = [];
let emit: (source: { tabId: number }, method: string, params: unknown) => void = () => {};
let attachFails = false;
(globalThis as any).chrome = {
  tabs: { get: async (id: number) => ({ id, url: 'https://app.test/', windowId: 1 }), onRemoved: { addListener: () => {} } },
  windows: { get: async () => ({ width: 1280, height: 900 }) },
  storage: { session: { get: async () => ({}), set: async () => {} }, local: { get: async () => ({}), set: async () => {} } },
  debugger: {
    attach: async () => { if (attachFails) throw new Error('Cannot access a chrome:// URL'); },
    detach: async () => {},
    sendCommand: async ({ tabId }: { tabId: number }, method: string, params: any) => {
      sent.push([tabId, method, params]);
      if (method === 'Runtime.enable') for (const [m, p] of replay) emit({ tabId }, m, p);
      if (method === 'Network.getResponseBody') return { body: bodies[params.requestId], base64Encoded: false };
      return { result: { value: 1 } };
    },
    onEvent: { addListener: (fn: typeof emit) => { emit = fn; } },
    onDetach: { addListener: () => {} },
  },
};

const { handleLogs } = await import('../extension/handlers/logs.js');
const { networkByTab, getTabBuffer, dropTabState } = await import('../extension/lib/state.js');
const { detachCdp } = await import('../extension/lib/cdp-session.js');
const { beginTakeover, markUserControl, beginResume, finishTakeover, forgetUserControl } =
  await import('../extension/lib/user-control.js');

function takeControl(tabId = TAB) {
  const begun = beginTakeover(tabId, { sessionId: 's1' })!;
  return markUserControl(tabId, begun.takeoverId)!;
}
function finishControl(tabId = TAB) {
  const record = beginTakeover(tabId, { sessionId: 's1' })!;
  beginResume(tabId, record.takeoverId);
  return finishTakeover(tabId, record.takeoverId)!;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const str = (value: string) => ({ type: 'string', value });
const frame = (functionName: string, lineNumber: number) => ({ functionName, url: APP, lineNumber, columnNumber: 2 });
const clock = (ts: number) => new Date(ts).toTimeString().slice(0, 8);
const push = (entry: Record<string, unknown>) => getTabBuffer(networkByTab, TAB).push(entry);
const lines = (text: string) => text.split('\n');

beforeEach(async () => {
  forgetUserControl(TAB);
  dropTabState(TAB);
  await detachCdp(TAB);
  sent.length = 0;
  replay = [];
  attachFails = false;
});

describe('browser_logs console block', () => {
  it('prints `error HH:MM:SS message (src:line)` and up to three stack lines for an error', async () => {
    const at = 1_700_000_100_000;
    replay = [['Runtime.consoleAPICalled', {
      type: 'error', timestamp: at, args: [str('save failed')],
      stackTrace: { callFrames: [frame('save', 9), frame('onClick', 19), frame('dispatch', 30), frame('extra', 40)] },
    }]];
    const res = await handleLogs({ tabId: TAB, kind: 'console' }) as any;
    expect(res.text).toBe([
      'console (1):',
      `error ${clock(at)} save failed (${APP}:10)`,
      `  at save (${APP}:10:3)`,
      `  at onClick (${APP}:20:3)`,
      `  at dispatch (${APP}:31:3)`,
    ].join('\n'));
    expect(res.messages[0]).toMatchObject({ level: 'error', source: `${APP}:10` });
  });

  it('includes uncaught errors and rejections, each location printed once', async () => {
    const at = 1_700_000_200_000;
    replay = [
      ['Runtime.exceptionThrown', { timestamp: at, exceptionDetails: { text: 'Uncaught', url: APP, lineNumber: 4, exception: { type: 'object', subtype: 'error', description: 'TypeError: x is not a function\n    at https://app.test/:5:30' } } }],
      ['Runtime.exceptionThrown', { timestamp: at + 1, exceptionDetails: { text: 'Uncaught (in promise)', url: APP, lineNumber: 9, exception: { type: 'string', value: 'nope' } } }],
    ];
    const res = await handleLogs({ tabId: TAB, kind: 'console' }) as any;
    expect(res.text).toBe([
      'console (2):',
      `error ${clock(at)} Uncaught TypeError: x is not a function (${APP}:5)`,
      '  at https://app.test/:5:30',
      `error ${clock(at + 1)} Uncaught (in promise) nope (${APP}:10)`,
    ].join('\n'));
  });

  it('filter is a case-insensitive substring of the message; errors:true keeps console errors only', async () => {
    replay = [
      ['Runtime.consoleAPICalled', { type: 'log', timestamp: 1, args: [str('alpha')] }],
      ['Runtime.consoleAPICalled', { type: 'error', timestamp: 2, args: [str('beta')] }],
      ['Runtime.consoleAPICalled', { type: 'warning', timestamp: 3, args: [str('gamma BETA')] }],
    ];
    const filtered = await handleLogs({ tabId: TAB, kind: 'console', filter: 'beta' }) as any;
    expect(filtered.messages.map((m: any) => m.text)).toEqual(['beta', 'gamma BETA']);
    expect(filtered.text.split('\n')[0]).toBe('console (2):');
    const errors = await handleLogs({ tabId: TAB, kind: 'console', errors: true }) as any;
    expect(errors.messages.map((m: any) => m.text)).toEqual(['beta']);
  });

  it('limit keeps the latest entries and says how many older ones were left out', async () => {
    replay = [
      ['Runtime.consoleAPICalled', { type: 'log', timestamp: 1, args: [str('alpha')] }],
      ['Runtime.consoleAPICalled', { type: 'log', timestamp: 2, args: [str('beta')] }],
      ['Runtime.consoleAPICalled', { type: 'log', timestamp: 3, args: [str('gamma')] }],
    ];
    const res = await handleLogs({ tabId: TAB, kind: 'console', limit: 1 }) as any;
    expect(res.messages.map((m: any) => m.text)).toEqual(['gamma']);
    expect(lines(res.text)[2]).toMatch(/^… 2 older not shown \(limit 1;/);
  });

  it('clear discards the console entries in Chrome', async () => {
    replay = [['Runtime.consoleAPICalled', { type: 'log', timestamp: 1, args: [str('a')] }]];
    await handleLogs({ tabId: TAB, kind: 'console', clear: true });
    expect(sent.map(([, m]) => m)).toContain('Runtime.discardConsoleEntries');
  });

  it('a debugger that cannot attach is DEBUGGER_UNAVAILABLE', async () => {
    attachFails = true;
    await expect(handleLogs({ tabId: TAB, kind: 'console' })).rejects.toThrow(/^DEBUGGER_UNAVAILABLE: cannot attach the debugger to tab 11/);
  });
});

describe('browser_logs network block', () => {
  it('prints one line per request: id, method, status or error, type, size, duration, URL', async () => {
    push({ id: '17', method: 'GET', url: 'https://api.test/items', status: 200, type: 'xmlhttprequest', durationMs: 120, responseHeaders: [{ name: 'Content-Length', value: '1200' }] });
    push({ id: '18', method: 'POST', url: 'https://ads.test/pixel', error: 'net::ERR_BLOCKED_BY_CLIENT', type: 'image', durationMs: 5 });
    push({ id: '19', method: 'GET', url: 'https://api.test/missing', status: 404, type: 'xmlhttprequest', durationMs: 8 });
    push({ id: '20', method: 'GET', url: 'https://app.test/', status: 200, type: 'main_frame', durationMs: 30 });
    const res = await handleLogs({ tabId: TAB, kind: 'network' }) as any;
    expect(res.text).toBe([
      'network (4):',
      'r17 GET 200 xhr 1.2kB 120ms https://api.test/items',
      'r18 POST ERR_BLOCKED_BY_CLIENT image 5ms https://ads.test/pixel',
      'r19 GET 404 xhr 8ms https://api.test/missing',
      'r20 GET 200 document 30ms https://app.test/',
    ].join('\n'));
    expect(sent).toEqual([]); // the network block never touches the debugger
  });

  it('errors:true keeps failed, 4xx and 5xx requests only; filter matches the URL', async () => {
    push({ id: '1', method: 'GET', url: 'https://api.test/ok', status: 200, type: 'xmlhttprequest' });
    push({ id: '2', method: 'GET', url: 'https://api.test/bad', status: 500, type: 'xmlhttprequest' });
    push({ id: '3', method: 'GET', url: 'https://ads.test/x', error: 'net::ERR_BLOCKED_BY_CLIENT', type: 'script' });
    const errors = await handleLogs({ tabId: TAB, kind: 'network', errors: true }) as any;
    expect(errors.requests.map((r: any) => r.id)).toEqual(['2', '3']);
    expect(lines(errors.text)[0]).toBe('network (2):');
    const filtered = await handleLogs({ tabId: TAB, kind: 'network', filter: 'API.TEST/OK' }) as any;
    expect(filtered.requests.map((r: any) => r.id)).toEqual(['1']);
  });

  it('a URL over 120 characters is cut in the line; the data keeps it whole', async () => {
    const long = `https://api.test/track?${'q=abcdefghij&'.repeat(20)}`;
    push({ id: '5', method: 'GET', url: long, status: 204, type: 'image', durationMs: 3 });
    const res = await handleLogs({ tabId: TAB, kind: 'network' }) as any;
    const line = lines(res.text)[1];
    expect(line.slice(line.indexOf('https://'))).toHaveLength(120);
    expect(line.endsWith('…')).toBe(true);
    expect(res.requests[0].url).toBe(long);
  });

  it('shows the latest 50 by default, up to 200 with limit', async () => {
    for (let i = 1; i <= 60; i++) push({ id: String(i), method: 'GET', url: `https://api.test/${i}`, status: 200, type: 'xmlhttprequest' });
    const def = await handleLogs({ tabId: TAB, kind: 'network' }) as any;
    expect(lines(def.text)[0]).toBe('network (50):');
    expect(lines(def.text)[1]).toMatch(/^r11 /);
    expect(lines(def.text).at(-2)).toMatch(/^r60 /);
    expect(lines(def.text).at(-1)).toMatch(/^… 10 older not shown \(limit 50;/);
    const all = await handleLogs({ tabId: TAB, kind: 'network', limit: 200 }) as any;
    expect(all.requests).toHaveLength(60);
    await expect(handleLogs({ tabId: TAB, kind: 'network', limit: 201 })).rejects.toThrow(/^INVALID_ARGUMENT: limit/);
  });

  it('clear empties the request buffer and leaves the console alone', async () => {
    replay = [['Runtime.consoleAPICalled', { type: 'log', timestamp: 1, args: [str('kept')] }]];
    push({ id: '1', method: 'GET', url: 'https://api.test/a', status: 200, type: 'xmlhttprequest' });
    await handleLogs({ tabId: TAB, kind: 'network', clear: true });
    expect(getTabBuffer(networkByTab, TAB)).toHaveLength(0);
    expect(sent.some(([, m]) => m === 'Runtime.discardConsoleEntries')).toBe(false);
  });

  it('lists the current page only: requests that started before its document request are counted in a note', async () => {
    const t = 1_700_000_000_000;
    push({ id: '1', method: 'GET', url: 'https://app.test/a', status: 200, type: 'main_frame', timestamp: t + 40, durationMs: 40 });
    push({ id: '2', method: 'GET', url: 'https://app.test/a.js', status: 404, type: 'script', timestamp: t + 60, durationMs: 10 });
    // Started on page a, ended after page b's document request started: it is page a's.
    push({ id: '3', method: 'GET', url: 'https://api.test/slow', status: 200, type: 'xmlhttprequest', timestamp: t + 160, durationMs: 120 });
    push({ id: '4', method: 'GET', url: 'https://app.test/b', status: 200, type: 'main_frame', timestamp: t + 150, durationMs: 50 });
    push({ id: '5', method: 'GET', url: 'https://app.test/b.js', status: 200, type: 'script', timestamp: t + 170, durationMs: 10 });
    const res = await handleLogs({ tabId: TAB, kind: 'network' }) as any;
    expect(res.text).toBe([
      'network (2):',
      'r4 GET 200 document 50ms https://app.test/b',
      'r5 GET 200 script 10ms https://app.test/b.js',
      '… 3 from earlier pages not shown (all: true lists them)',
    ].join('\n'));
    expect((await handleLogs({ tabId: TAB, kind: 'network', all: true }) as any).requests.map((r: any) => r.id)).toEqual(['1', '2', '3', '4', '5']);
    // The note counts only what the filters would have shown.
    expect(lines((await handleLogs({ tabId: TAB, kind: 'network', errors: true }) as any).text)).toEqual([
      'network (0):',
      '… 1 from earlier pages not shown (all: true lists them)',
    ]);
  });

  it('since lists what ended after that request, in the order requests ended; an id no longer kept falls back to later ids', async () => {
    const t = 1_700_000_000_000;
    push({ id: '10', method: 'GET', url: 'https://app.test/', status: 200, type: 'main_frame', timestamp: t + 10, durationMs: 10 });
    push({ id: '12', method: 'GET', url: 'https://api.test/b', status: 200, type: 'xmlhttprequest', timestamp: t + 20, durationMs: 5 });
    push({ id: '11', method: 'GET', url: 'https://api.test/a', status: 200, type: 'xmlhttprequest', timestamp: t + 30, durationMs: 15 });
    push({ id: '13', method: 'GET', url: 'https://api.test/c', status: 200, type: 'xmlhttprequest', timestamp: t + 40, durationMs: 5 });
    const after12 = await handleLogs({ tabId: TAB, kind: 'network', since: 'r12' }) as any;
    expect(after12.requests.map((r: any) => r.id)).toEqual(['11', '13']);
    expect((await handleLogs({ tabId: TAB, kind: 'network', since: '13' }) as any).text).toBe('network (0):');
    expect((await handleLogs({ tabId: TAB, kind: 'network', since: 'r9' }) as any).requests.map((r: any) => r.id)).toEqual(['10', '12', '11', '13']);
  });

  it('since and all apply to network requests only, and not with requestId', async () => {
    await expect(handleLogs({ tabId: TAB, kind: 'network', since: 'abc' })).rejects.toThrow(/^INVALID_ARGUMENT: since is a request id/);
    await expect(handleLogs({ tabId: TAB, kind: 'console', since: 'r1' })).rejects.toThrow(/^INVALID_ARGUMENT: since applies to network requests/);
    await expect(handleLogs({ tabId: TAB, kind: 'console', all: true })).rejects.toThrow(/^INVALID_ARGUMENT: all applies to network requests/);
    await expect(handleLogs({ tabId: TAB, requestId: 'r1', since: 'r1' })).rejects.toThrow(/^INVALID_ARGUMENT: requestId reads one request/);
  });

  it('kind left out with clear clears both blocks', async () => {
    replay = [['Runtime.consoleAPICalled', { type: 'log', timestamp: 1, args: [str('gone')] }]];
    push({ id: '1', method: 'GET', url: 'https://api.test/a', status: 200, type: 'xmlhttprequest' });
    const res = await handleLogs({ tabId: TAB, clear: true }) as any;
    expect(res.messages.map((m: any) => m.text)).toEqual(['gone']);
    expect(sent.some(([, m]) => m === 'Runtime.discardConsoleEntries')).toBe(true);
    expect(getTabBuffer(networkByTab, TAB)).toHaveLength(0);
  });
});

describe('browser_logs requestId detail', () => {
  it('shows method, URL, status, timing, redacted headers and the form payload; r-prefix and bare id both work', async () => {
    push({
      id: '21', method: 'POST', url: 'https://api.test/login', status: 200, type: 'xmlhttprequest', durationMs: 42,
      requestHeaders: [{ name: 'Authorization', value: '[redacted]' }, { name: 'Content-Type', value: 'application/x-www-form-urlencoded' }],
      responseHeaders: [{ name: 'content-type', value: 'application/json' }],
      requestBody: { kind: 'form', fields: { user: ['ann'], password: ['[redacted]'] } },
    });
    const one = await handleLogs({ tabId: TAB, requestId: 'r21' }) as any;
    expect(one.text).toBe([
      'r21 POST https://api.test/login',
      'status: 200',
      'type: xhr',
      'timing: 42ms',
      'request headers:',
      '  Authorization: [redacted]',
      '  Content-Type: application/x-www-form-urlencoded',
      'response headers:',
      '  content-type: application/json',
      'payload (form): user=ann&password=[redacted]',
      'response body: capture is off: call browser_logs with bodies:true, then repeat the request',
    ].join('\n'));
    expect((await handleLogs({ tabId: TAB, requestId: '21' }) as any).request.id).toBe('21');
  });

  it('an unknown id is NOT_FOUND: request <id>', async () => {
    await expect(handleLogs({ tabId: TAB, requestId: 'r999' })).rejects.toThrow(/^NOT_FOUND: request r999/);
  });

  it('bodies:true keeps response bodies from then on; the body comes back redacted by requestId', async () => {
    push({ id: '22', method: 'POST', url: 'https://api.test/session', status: 200, type: 'xmlhttprequest', durationMs: 42, timestamp: WALL * 1000 + 50 });
    const started = await handleLogs({ tabId: TAB, kind: 'network', bodies: true }) as any;
    expect(started.text).toBe('network (1):\nr22 POST 200 xhr 42ms https://api.test/session\nresponse bodies: capture on for tab 11. Repeat the request, then read its body: browser_logs { tabId, requestId }.');
    // The request is repeated: CDP sees it (method + URL), the webRequest entry for it is pushed too.
    bodies.c1 = '{"token":"abc","items":[1]}';
    emit({ tabId: TAB }, 'Network.requestWillBeSent', { requestId: 'c1', request: { url: 'https://api.test/session', method: 'POST' }, wallTime: WALL, type: 'XHR' });
    emit({ tabId: TAB }, 'Network.responseReceived', { requestId: 'c1', response: { status: 200, mimeType: 'application/json' } });
    emit({ tabId: TAB }, 'Network.loadingFinished', { requestId: 'c1', encodedDataLength: 40 });
    await new Promise((r) => setTimeout(r, 5));
    const one = await handleLogs({ tabId: TAB, requestId: 'r22', bodies: true }) as any;
    expect(one.request.responseBody).toMatchObject({ text: '{"token":"[redacted]","items":[1]}', redacted: ['token'] });
    const safe = '{"token":"[redacted]","items":[1]}';
    expect(one.text).toContain(`response body (${safe.length} chars, secrets redacted):\n${safe}`);
    expect(one.text).not.toContain('abc');
    expect(one.bodyCapture).toEqual({ active: true, bodies: 1 });
  });

  it('bodies:false stops the capture; a body already kept stays readable', async () => {
    await handleLogs({ tabId: TAB, kind: 'network', bodies: true });
    const stopped = await handleLogs({ tabId: TAB, kind: 'network', bodies: false }) as any;
    expect(stopped.text).toBe('network (0):\nresponse bodies: capture off for tab 11.');
    expect(stopped.bodyCapture).toEqual({ active: false, bodies: 0 });
  });

  it('clear cannot be combined with requestId, bodies cannot be asked for the console', async () => {
    await expect(handleLogs({ tabId: TAB, requestId: 'r1', clear: true })).rejects.toThrow(/^INVALID_ARGUMENT: clear/);
    await expect(handleLogs({ tabId: TAB, kind: 'console', bodies: true })).rejects.toThrow(/^INVALID_ARGUMENT: bodies/);
    await expect(handleLogs({ tabId: TAB, kind: 'console', requestId: 'r1' })).rejects.toThrow(/^INVALID_ARGUMENT: requestId/);
  });
});

describe('browser_logs during user control (Task 3 fix I1)', () => {
  it('body capture neither fetches nor stores bodies from the user-control window, and resumes after Done', async () => {
    await handleLogs({ tabId: TAB, kind: 'network', bodies: true });
    const now = Date.now();
    // Completed strictly before the takeover begins: exclusion windows are
    // inclusive at startedAt (fail closed), so an entry stamped in the same
    // millisecond as the takeover is withheld at read time (NOT_FOUND).
    push({ id: '50', method: 'POST', url: 'https://api.test/login', status: 200, type: 'xmlhttprequest', durationMs: 10, timestamp: now - 1_000 });
    bodies.cUser = '{"session":"USER-WINDOW-SECRET"}';
    takeControl();
    emit({ tabId: TAB }, 'Network.requestWillBeSent', { requestId: 'cUser', request: { url: 'https://api.test/login', method: 'POST' }, wallTime: now / 1000, type: 'XHR' });
    emit({ tabId: TAB }, 'Network.responseReceived', { requestId: 'cUser', response: { status: 200, mimeType: 'application/json' } });
    emit({ tabId: TAB }, 'Network.loadingFinished', { requestId: 'cUser', encodedDataLength: 40 });
    await sleep(20);
    expect(sent.filter(([, m]) => m === 'Network.getResponseBody')).toEqual([]);
    finishControl();
    const during = await handleLogs({ tabId: TAB, requestId: 'r50' }) as any;
    expect(during.text).not.toContain('USER-WINDOW-SECRET');
    expect(during.request.responseBody?.text).toBeUndefined();
    // Capture resumes cleanly after Done: a fresh request's body is kept again.
    // Its start (timestamp - duration) must fall after Done, not inside the window.
    const later = Date.now() + 100;
    push({ id: '51', method: 'POST', url: 'https://api.test/after', status: 200, type: 'xmlhttprequest', durationMs: 10, timestamp: later });
    bodies.cAfter = '{"ok":true}';
    emit({ tabId: TAB }, 'Network.requestWillBeSent', { requestId: 'cAfter', request: { url: 'https://api.test/after', method: 'POST' }, wallTime: later / 1000, type: 'XHR' });
    emit({ tabId: TAB }, 'Network.responseReceived', { requestId: 'cAfter', response: { status: 200, mimeType: 'application/json' } });
    emit({ tabId: TAB }, 'Network.loadingFinished', { requestId: 'cAfter', encodedDataLength: 12 });
    await sleep(20);
    const after = await handleLogs({ tabId: TAB, requestId: 'r51' }) as any;
    expect(after.request.responseBody).toMatchObject({ text: '{"ok":true}' });
  });

  it('refuses to start or stop body capture during user control (suspend, not teardown)', async () => {
    takeControl();
    await expect(handleLogs({ tabId: TAB, kind: 'network', bodies: true }))
      .rejects.toThrow(/^USER_IN_CONTROL: The user is controlling tab 11\./);
    finishControl();
    const started = await handleLogs({ tabId: TAB, kind: 'network', bodies: true }) as any;
    expect(started.bodyCapture.active).toBe(true);
    takeControl();
    await expect(handleLogs({ tabId: TAB, kind: 'network', bodies: false }))
      .rejects.toThrow(/^USER_IN_CONTROL: The user is controlling tab 11\./);
    finishControl();
    const still = await handleLogs({ tabId: TAB, kind: 'network' }) as any;
    expect(still.bodyCapture.active).toBe(true);
    const stopped = await handleLogs({ tabId: TAB, kind: 'network', bodies: false }) as any;
    expect(stopped.bodyCapture.active).toBe(false);
  });

  it('console replay after Done withholds entries logged during the user-control window', async () => {
    const record = takeControl();
    await sleep(5);
    const finished = finishControl();
    replay = [
      ['Runtime.consoleAPICalled', { type: 'log', timestamp: record.startedAt - 5_000, args: [str('before')] }],
      ['Runtime.consoleAPICalled', { type: 'log', timestamp: record.startedAt + 1, args: [str('during-secret')] }],
      ['Runtime.consoleAPICalled', { type: 'error', timestamp: finished.finishedAt! - 1, args: [str('during-error')] }],
      ['Runtime.consoleAPICalled', { type: 'log', timestamp: finished.finishedAt! + 5_000, args: [str('after')] }],
    ];
    const res = await handleLogs({ tabId: TAB, kind: 'console' }) as any;
    expect(res.messages.map((m: any) => m.text)).toEqual(['before', 'after']);
    expect(res.text).not.toContain('during');
  });
});

describe('browser_logs network read-time exclusion (Fix 2 round 1)', () => {
  it('withholds buffered entries that started/completed in a window or have no established start after it', async () => {
    const record = takeControl();
    await sleep(5);
    const finished = finishControl();
    // Entries as a pre-load capture race could have stored them.
    push({ id: '60', method: 'GET', url: 'https://app.test/before', status: 200, type: 'xmlhttprequest', timestamp: record.startedAt - 4_000, durationMs: 10 });
    push({ id: '61', method: 'POST', url: 'https://app.test/login-secret', status: 200, type: 'xmlhttprequest', timestamp: finished.finishedAt! + 4_000, durationMs: finished.finishedAt! + 4_000 - (record.startedAt + 1) });
    push({ id: '62', method: 'GET', url: 'https://app.test/unknown-start-secret', status: 200, type: 'xmlhttprequest', timestamp: finished.finishedAt! + 5_000 });
    push({ id: '63', method: 'GET', url: 'https://app.test/after', status: 200, type: 'xmlhttprequest', timestamp: finished.finishedAt! + 6_000, durationMs: 10 });
    const res = await handleLogs({ tabId: TAB, kind: 'network', all: true }) as any;
    expect(res.requests.map((r: any) => r.id)).toEqual(['60', '63']);
    expect(res.text).not.toContain('secret');
    await expect(handleLogs({ tabId: TAB, requestId: 'r61' })).rejects.toThrow(/^NOT_FOUND: request r61/);
    await expect(handleLogs({ tabId: TAB, requestId: 'r62' })).rejects.toThrow(/^NOT_FOUND: request r62/);
    expect((await handleLogs({ tabId: TAB, requestId: 'r63' }) as any).request.url).toContain('/after');
  });
});
