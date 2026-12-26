import { beforeEach, describe, expect, it } from 'vitest';

(globalThis as any).chrome = {
  tabs: { get: async (id: number) => ({ id, url: 'https://example.test/', windowId: 1 }) },
  storage: { session: { get: async () => ({}), set: async () => {} }, local: { get: async () => ({}), set: async () => {} } },
};

const { createNetworkCapture, redactHeaders, redactUrl, listView, pushNetworkEntry, REDACTED } = await import('../extension/lib/network-capture.js');
const { handleLogs } = await import('../extension/handlers/logs.js');
const { networkByTab, getTabBuffer } = await import('../extension/lib/state.js');

const LONG = `https://example.test/track?${Array.from({ length: 40 }, (_, i) => `param${i}=${'v'.repeat(15)}`).join('&')}`;

function capture() {
  const stored: Array<[number, any]> = [];
  const c = createNetworkCapture({ store: (tabId: number, entry: any) => { stored.push([tabId, entry]); pushNetworkEntry(getTabBuffer(networkByTab, tabId), entry); } });
  return { c, stored };
}

function request(c: any, id: string, url: string, { type = 'xmlhttprequest', status = 200, error = '', at = 1000, ms = 42, reqHeaders = [] as any[], resHeaders = [] as any[] } = {}) {
  c.onBeforeRequest({ requestId: id, tabId: 5, url, method: 'GET', type, timeStamp: at });
  c.onSendHeaders({ requestId: id, tabId: 5, requestHeaders: reqHeaders });
  if (error) c.onErrorOccurred({ requestId: id, tabId: 5, url, method: 'GET', type, error, timeStamp: at + ms });
  else c.onCompleted({ requestId: id, tabId: 5, url, method: 'GET', type, statusCode: status, responseHeaders: resHeaders, timeStamp: at + ms });
}

describe('network capture (webRequest → per-tab buffer)', () => {
  beforeEach(() => { networkByTab.clear(); });

  it('redacts credential-bearing headers and keeps the rest', () => {
    expect(redactHeaders([
      { name: 'Authorization', value: 'Bearer abc' }, { name: 'Cookie', value: 'sid=1' }, { name: 'X-API-Key', value: 'k' },
      { name: 'x-csrf-token', value: 't' }, { name: 'Content-Type', value: 'application/json' }, { name: 'Accept' },
    ])).toEqual([
      { name: 'Authorization', value: REDACTED }, { name: 'Cookie', value: REDACTED }, { name: 'X-API-Key', value: REDACTED },
      { name: 'x-csrf-token', value: REDACTED }, { name: 'Content-Type', value: 'application/json' }, { name: 'Accept', value: '' },
    ]);
    expect(redactHeaders(undefined)).toBeUndefined();
  });

  it('records id, duration and redacted headers; failures keep their error; non-tab requests are ignored', () => {
    const { c, stored } = capture();
    request(c, '7', 'https://example.test/api/data', {
      reqHeaders: [{ name: 'Authorization', value: 'Bearer abc' }],
      resHeaders: [{ name: 'x-test-header', value: 'bc-fixture' }],
    });
    request(c, '8', 'https://example.test/missing', { error: 'net::ERR_BLOCKED_BY_CLIENT', ms: 5 });
    c.onCompleted({ requestId: '9', tabId: -1, url: 'https://sw.example/', method: 'GET', type: 'other', statusCode: 200, timeStamp: 1 });
    expect(stored.map(([tab]) => tab)).toEqual([5, 5]);
    expect(stored[0][1]).toEqual({
      id: '7', method: 'GET', url: 'https://example.test/api/data', status: 200, type: 'xmlhttprequest', timestamp: 1042,
      durationMs: 42,
      requestHeaders: [{ name: 'Authorization', value: REDACTED }],
      responseHeaders: [{ name: 'x-test-header', value: 'bc-fixture' }],
    });
    expect(stored[1][1]).toMatchObject({ id: '8', error: 'net::ERR_BLOCKED_BY_CLIENT', durationMs: 5 });
    expect(stored[1][1].status).toBeUndefined();
  });

  it('a request whose start was never seen still lands, without a duration', () => {
    const { c, stored } = capture();
    c.onCompleted({ requestId: 'x', tabId: 5, url: 'https://example.test/', method: 'GET', type: 'main_frame', statusCode: 200, timeStamp: 1 });
    expect(stored[0][1]).toEqual({ id: 'x', method: 'GET', url: 'https://example.test/', status: 200, type: 'main_frame', timestamp: 1 });
  });

  it('list view is lean: long URLs are cut with a marker unless fullUrls, headers stay out', () => {
    const entry = { id: '1', method: 'GET', url: LONG, status: 204, type: 'image', timestamp: 1, durationMs: 3, requestHeaders: [], responseHeaders: [] };
    const lean = listView(entry, {});
    expect(lean.url.length).toBeLessThan(240);
    expect(lean.url).toMatch(/…\[\+\d+ chars\]$/);
    expect(lean).not.toHaveProperty('requestHeaders');
    expect(lean).not.toHaveProperty('responseHeaders');
    expect(listView(entry, { fullUrls: true }).url).toBe(LONG);
  });
});

describe('browser_logs network block and requestId', () => {
  beforeEach(() => {
    networkByTab.clear();
    const { c } = capture();
    request(c, '1', 'https://example.test/', { type: 'main_frame' });
    request(c, '2', 'https://example.test/api/data', { reqHeaders: [{ name: 'Cookie', value: 'sid=1' }], resHeaders: [{ name: 'x-test-header', value: 'bc-fixture' }] });
    request(c, '3', LONG, { type: 'image', status: 204 });
    request(c, '4', 'https://example.test/app.js', { type: 'script' });
  });

  it('filters the URLs case-insensitively', async () => {
    const urls = async (filter: string) => (await handleLogs({ tabId: 5, kind: 'network', filter }) as any).requests.map((r: any) => r.id);
    expect(await urls('API/DATA')).toEqual(['2']);
    expect(await urls('example.test')).toEqual(['1', '2', '3', '4']);
    expect(await urls('nothing-matches')).toEqual([]);
  });

  it('prints one line per request with a shortened URL, and returns one request in full by requestId', async () => {
    const res = await handleLogs({ tabId: 5, kind: 'network' }) as any;
    const lines = res.text.split('\n');
    expect(lines[0]).toBe('network (4):');
    expect(lines).toContain('r2 GET 200 xhr 42ms https://example.test/api/data');
    const long = lines.find((l: string) => l.startsWith('r3 '));
    expect(long).toMatch(/^r3 GET 204 image 42ms https:\/\/.*…$/);
    expect(long.slice(long.indexOf('https://'))).toHaveLength(120);
    expect(res.requests.every((r: any) => !('requestHeaders' in r))).toBe(true);
    expect(res.requests[2].url).toBe(LONG); // the data keeps the full URL; only the line is cut

    const one = await handleLogs({ tabId: 5, requestId: 'r2' }) as any;
    expect(one).toMatchObject({
      success: true,
      request: {
        id: '2', status: 200, durationMs: 42,
        requestHeaders: [{ name: 'Cookie', value: REDACTED }],
        responseHeaders: [{ name: 'x-test-header', value: 'bc-fixture' }],
      },
    });
    expect(one.text).toContain(`Cookie: ${REDACTED}`);
    expect(one.text).toContain('x-test-header: bc-fixture');
    expect((await handleLogs({ tabId: 5, requestId: '3' }) as any).request.url).toBe(LONG);
    await expect(handleLogs({ tabId: 5, requestId: 'nope' })).rejects.toThrow(/^NOT_FOUND: request nope/);
  });

  it('rejects a kind or a limit outside the contract instead of returning nothing', async () => {
    await expect(handleLogs({ tabId: 5, kind: 'pictures' })).rejects.toThrow(/^INVALID_ARGUMENT: kind/);
    await expect(handleLogs({ tabId: 5, kind: 'network', limit: 201 })).rejects.toThrow(/^INVALID_ARGUMENT: limit/);
  });

});

describe('secret query values never reach the buffer (L3)', () => {
  beforeEach(() => { networkByTab.clear(); });

  it('a stored request URL has its secret-looking query values masked; the navigation URL is untouched', () => {
    const { c, stored } = capture();
    request(c, 'q1', 'https://api.test/items?access_token=abc123&page=2');
    expect(stored[0][1].url).toBe('https://api.test/items?access_token=***&page=2');
    expect(redactUrl('https://api.test/a?secret=1#frag')).toBe('https://api.test/a?secret=***#frag');
  });
});

describe('user-control exclusion survives eviction and recycle (Fix 2)', () => {
  it('overflowing the dropped-marker cap never lets an unfinished human-window request land', () => {
    const stored: any[] = [];
    let suspended = true;
    const c = createNetworkCapture({ store: (_t: number, e: any) => stored.push(e), suspended: () => suspended });
    for (let i = 0; i <= 2000; i++) {
      c.onBeforeRequest({ requestId: `h${i}`, tabId: 5, url: 'https://human.test/', method: 'GET', type: 'xmlhttprequest', timeStamp: 1000 + i });
    }
    suspended = false; // Done: the oldest marker was evicted by the cap
    c.onCompleted({ requestId: 'h0', tabId: 5, url: 'https://human.test/secret', method: 'GET', type: 'xmlhttprequest', statusCode: 200, responseHeaders: [{ name: 'x-secret', value: 'v' }], timeStamp: 9999 });
    expect(stored).toEqual([]);
    // Overflow fails closed for unknown starts on that tab only.
    c.onCompleted({ requestId: 'never-seen', tabId: 5, url: 'https://human.test/', method: 'GET', type: 'xmlhttprequest', statusCode: 200, timeStamp: 9999 });
    c.onCompleted({ requestId: 'never-seen-6', tabId: 6, url: 'https://agent.test/', method: 'GET', type: 'xmlhttprequest', statusCode: 200, timeStamp: 9999 });
    expect(stored.map((e) => e.id)).toEqual(['never-seen-6']);
  });

  it('a completion whose start cannot be established is dropped on a tab with an exclusion window (worker recycle)', () => {
    const stored: any[] = [];
    const c = createNetworkCapture({
      store: (_t: number, e: any) => stored.push(e),
      suspended: () => false, // Done was pressed after the recycle
      hasExclusion: (tabId: number) => tabId === 5,
    });
    c.onCompleted({ requestId: 'inflight', tabId: 5, url: 'https://human.test/secret', method: 'GET', type: 'xmlhttprequest', statusCode: 200, timeStamp: 5000 });
    c.onCompleted({ requestId: 'other-tab', tabId: 6, url: 'https://agent.test/', method: 'GET', type: 'xmlhttprequest', statusCode: 200, timeStamp: 5000 });
    expect(stored.map((e) => e.id)).toEqual(['other-tab']);
  });

  it('a known start or completion inside an exclusion window is dropped; agent-era requests around it are kept', () => {
    const stored: any[] = [];
    const c = createNetworkCapture({
      store: (_t: number, e: any) => stored.push(e),
      suspended: () => false, // start seen before the restored record landed
      excludedAt: (_t: number, ts: number) => ts >= 100 && ts <= 200,
      hasExclusion: () => true,
    });
    const req = (id: string, at: number, done: number) => {
      c.onBeforeRequest({ requestId: id, tabId: 5, url: `https://x.test/${id}`, method: 'GET', type: 'xmlhttprequest', timeStamp: at });
      c.onCompleted({ requestId: id, tabId: 5, url: `https://x.test/${id}`, method: 'GET', type: 'xmlhttprequest', statusCode: 200, timeStamp: done });
    };
    req('started-during', 150, 300);
    req('completed-during', 50, 150);
    req('before', 10, 90);
    req('spanning', 50, 300); // agent-era start, ends after Done: kept
    req('after', 250, 300);
    expect(stored.map((e) => e.id)).toEqual(['before', 'spanning', 'after']);
  });

  it('response-body capture never fetches a body whose request started in an exclusion window', async () => {
    const { createBodyCapture } = await import('../extension/lib/response-bodies.js');
    let fetched = 0;
    const cap = createBodyCapture({
      getBody: async () => { fetched++; return { body: '{"secret":1}', base64Encoded: false }; },
      suspended: () => false,
      excludedAt: (ts: number) => ts >= 100_000 && ts <= 200_000,
    });
    cap.onEvent('Network.requestWillBeSent', { requestId: 'b1', request: { url: 'https://x.test/login', method: 'POST' }, wallTime: 150, type: 'XHR' });
    cap.onEvent('Network.responseReceived', { requestId: 'b1', response: { status: 200, mimeType: 'application/json' } });
    await cap.onEvent('Network.loadingFinished', { requestId: 'b1', encodedDataLength: 12 });
    expect(fetched).toBe(0);
    expect(cap.size).toBe(0);
  });
});

describe('pre-load fail-closed and tab prune (Fix 2 round 1)', () => {
  it('stores nothing before exclusions are loaded; a request started pre-load stays dropped after load', () => {
    const stored: any[] = [];
    let loaded = false;
    const c = createNetworkCapture({ store: (_t: number, e: any) => stored.push(e), loaded: () => loaded });
    // The completion that wakes the recycled worker, before restore lands.
    c.onCompleted({ requestId: 'wake', tabId: 5, url: 'https://human.test/secret', method: 'GET', type: 'xmlhttprequest', statusCode: 200, timeStamp: 1000 });
    c.onBeforeRequest({ requestId: 'started-preload', tabId: 5, url: 'https://human.test/login', method: 'POST', type: 'xmlhttprequest', timeStamp: 1001, requestBody: { formData: { password: ['hunter2'] } } });
    c.onSendHeaders({ requestId: 'started-preload', tabId: 5, requestHeaders: [{ name: 'Cookie', value: 'sid=1' }] });
    loaded = true;
    c.onCompleted({ requestId: 'started-preload', tabId: 5, url: 'https://human.test/login', method: 'POST', type: 'xmlhttprequest', statusCode: 200, timeStamp: 2000 });
    expect(stored).toEqual([]);
    // Capture resumes once loaded.
    c.onBeforeRequest({ requestId: 'after', tabId: 5, url: 'https://agent.test/', method: 'GET', type: 'xmlhttprequest', timeStamp: 3000 });
    c.onCompleted({ requestId: 'after', tabId: 5, url: 'https://agent.test/', method: 'GET', type: 'xmlhttprequest', statusCode: 200, timeStamp: 3010 });
    expect(stored.map((e) => e.id)).toEqual(['after']);
  });

  it('forgetTab prunes the dropped-overflow mark (and pending/dropped markers) for a closed tab', () => {
    const stored: any[] = [];
    let suspended = true;
    const c = createNetworkCapture({ store: (_t: number, e: any) => stored.push(e), suspended: () => suspended });
    for (let i = 0; i <= 2000; i++) {
      c.onBeforeRequest({ requestId: `h${i}`, tabId: 5, url: 'https://human.test/', method: 'GET', type: 'xmlhttprequest', timeStamp: 1000 + i });
    }
    suspended = false;
    c.forgetTab(5);
    // Tab id closed and (in this unit stand-in) reused: no stale fail-closed mark.
    c.onCompleted({ requestId: 'never-seen', tabId: 5, url: 'https://agent.test/', method: 'GET', type: 'xmlhttprequest', statusCode: 200, timeStamp: 9999 });
    expect(stored.map((e) => e.id)).toEqual(['never-seen']);
  });
});

describe('body capture pre-load fail-closed (Fix 2 round 1)', () => {
  it('fetches nothing before exclusions are loaded', async () => {
    const { createBodyCapture } = await import('../extension/lib/response-bodies.js');
    let fetched = 0;
    let loaded = false;
    const cap = createBodyCapture({
      getBody: async () => { fetched++; return { body: '{"secret":1}', base64Encoded: false }; },
      suspended: () => false,
      loaded: () => loaded,
    });
    cap.onEvent('Network.requestWillBeSent', { requestId: 'b1', request: { url: 'https://x.test/login', method: 'POST' }, wallTime: 150, type: 'XHR' });
    cap.onEvent('Network.responseReceived', { requestId: 'b1', response: { status: 200, mimeType: 'application/json' } });
    await cap.onEvent('Network.loadingFinished', { requestId: 'b1', encodedDataLength: 12 });
    expect(fetched).toBe(0);
    expect(cap.size).toBe(0);
    loaded = true;
    cap.onEvent('Network.requestWillBeSent', { requestId: 'b2', request: { url: 'https://x.test/ok', method: 'GET' }, wallTime: 300, type: 'XHR' });
    cap.onEvent('Network.responseReceived', { requestId: 'b2', response: { status: 200, mimeType: 'application/json' } });
    await cap.onEvent('Network.loadingFinished', { requestId: 'b2', encodedDataLength: 12 });
    expect(cap.size).toBe(1);
  });
});
