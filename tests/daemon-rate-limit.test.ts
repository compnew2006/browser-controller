import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildIpcHello } from '../mcp-server/src/protocol/index.js';
import { DEFAULT_RATE_LIMIT_PER_MIN, RATE_LIMITED_PATTERN } from '../mcp-server/src/core/rate-limit.js';
import { freePort } from './helpers/free-port.js';

/**
 * The daemon's per-minute limiter (spec 012, D1 / T5).
 *
 * These run the REAL compiled daemon as a subprocess with a throwaway
 * BC_STATE_DIR, so the user's real daemon is untouched, and they speak the
 * same line-delimited IPC protocol the MCP server uses.
 *
 * A call that the limiter refuses never reaches the extension: the daemon
 * answers it outright (RATE_LIMITED, with the seconds to the window reset).
 * That is what keeps a runaway agent from pegging the extension's per-tab
 * mutex — the page cannot freeze because the calls are refused, not queued.
 *
 * The daemon under test is the COMPILED mcp-server/dist/daemon.js, while the
 * pattern and the default come from the SOURCE module (the repo's convention
 * — see tests/daemon.test.ts). `npm test` runs scripts/check-build.mjs first,
 * so a stale build fails the suite; running this file alone skips that check,
 * so build before you trust a result.
 */

/** The value the plan approved (T081). The default must be exactly this. */
const APPROVED_LIMIT = 600;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DAEMON = path.join(__dirname, '..', 'mcp-server', 'dist', 'daemon.js');

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** One answer from the daemon. */
interface CallResult {
  id: string;
  /** '' when the call succeeded. */
  error: string;
  /** Milliseconds between sending the call and its answer. */
  ms: number;
  /** The answer is the limiter's refusal. */
  refused: boolean;
}

/**
 * One IPC client on the daemon's socket: it sends calls and collects the
 * answers. Every client gets its own budget, so a test can hold two of them
 * and watch one run out while the other is still served.
 */
class IpcClient {
  readonly results: CallResult[] = [];
  private socket: net.Socket;
  private buf = '';
  private sentAt = new Map<string, number>();
  private waiters: Array<{ match: (r: CallResult) => boolean; resolve: (r: CallResult) => void }> = [];
  private welcomed = false;
  private welcomeWaiters: Array<() => void> = [];

  constructor(socket: net.Socket) {
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      this.buf += chunk;
      let nl;
      while ((nl = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        let msg: any;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.kind === 'ping') { try { socket.write(JSON.stringify({ kind: 'pong' }) + '\n'); } catch { /* closing */ } continue; }
        if (msg.kind === 'welcome') {
          this.welcomed = true;
          for (const resolve of this.welcomeWaiters.splice(0)) resolve();
          continue;
        }
        if (msg.kind !== 'result') continue;
        const at = this.sentAt.get(msg.id) ?? Date.now();
        const error = msg.success ? '' : String(msg.error || 'error');
        const result: CallResult = { id: msg.id, error, ms: Date.now() - at, refused: /Rate limit exceeded/i.test(error) };
        this.results.push(result);
        for (const waiter of [...this.waiters]) {
          if (!waiter.match(result)) continue;
          this.waiters = this.waiters.filter((w) => w !== waiter);
          waiter.resolve(result);
        }
      }
    });
  }

  send(id: string, tool: string, params: unknown): void {
    this.sentAt.set(id, Date.now());
    this.socket.write(JSON.stringify({ kind: 'call', id, tool, params }) + '\n');
  }

  waitForWelcome(timeoutMs: number): Promise<void> {
    if (this.welcomed) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no welcome within the timeout')), timeoutMs);
      this.welcomeWaiters.push(() => { clearTimeout(timer); resolve(); });
    });
  }

  /** The first answer that matches. */
  waitFor(match: (r: CallResult) => boolean, timeoutMs: number): Promise<CallResult> {
    const existing = this.results.find(match);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no matching answer within the timeout')), timeoutMs);
      this.waiters.push({ match, resolve: (r) => { clearTimeout(timer); resolve(r); } });
    });
  }

  /** Wait until `n` answers have come back. */
  async waitForCount(n: number, timeoutMs: number): Promise<CallResult[]> {
    const deadline = Date.now() + timeoutMs;
    while (this.results.length < n && Date.now() < deadline) await sleep(20);
    if (this.results.length < n) {
      throw new Error(`only ${this.results.length}/${n} answers within ${timeoutMs} ms`);
    }
    return this.results.slice();
  }

  close(): void {
    this.socket.destroy();
  }
}

/** One daemon instance with its own state dir, socket and limit. */
class RateLimitedDaemon {
  private proc: ChildProcess | null = null;
  private state = '';
  private sock = '';
  private tokenFile = '';
  private stdout = '';
  private stderr = '';
  token = '';
  port = 0;

  /**
   * @param limit the per-minute budget, or null to leave the daemon's own
   *   default in place (that is how the shipped default is tested).
   * @param windowMs the window the budget is spent in.
   */
  async start(limit: number | null, windowMs?: number): Promise<void> {
    this.state = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-rl-'));
    this.sock = path.join(this.state, 'daemon.sock');
    this.tokenFile = path.join(this.state, 'token.json');
    this.port = await freePort();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      BC_STATE_DIR: this.state,
      BC_HEARTBEAT_MS: '60000',     // don't evict mid-test
      BC_RECONNECT_WAIT_MS: '0',    // no extension here: keep the plain 5 s wait
      WS_PORT: String(this.port),
      WS_HOST: '127.0.0.1',
    };
    if (limit === null) delete env.BC_RATE_LIMIT_PER_MIN;
    else env.BC_RATE_LIMIT_PER_MIN = String(limit);
    if (windowMs !== undefined) env.BC_RATE_LIMIT_WINDOW_MS = String(windowMs);
    this.proc = spawn(process.execPath, [DIST_DAEMON], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    // Both pipes are drained: an unread pipe is a latent hang.
    this.proc.stdout?.on('data', (d) => { this.stdout += d.toString(); });
    this.proc.stderr?.on('data', (d) => { this.stderr += d.toString(); });
    for (let i = 0; i < 80; i++) {
      const ok = await new Promise<boolean>((resolve) => {
        const s = net.createConnection(this.sock);
        s.once('connect', () => { s.destroy(); resolve(true); });
        s.once('error', () => resolve(false));
      });
      if (ok) {
        const born = Date.now();
        while (Date.now() - born < 4000) {
          try {
            const parsed = JSON.parse(fs.readFileSync(this.tokenFile, 'utf8'));
            if (parsed.token) { this.token = parsed.token; return; }
          } catch { /* not yet */ }
          await sleep(50);
        }
      }
      await sleep(50);
    }
    throw new Error(`the rate-limit daemon never came up. stderr:\n${this.stderr}`);
  }

  /** A client on this daemon. Each one gets its own budget. */
  async connect(agentName = 'RateLimitAgent'): Promise<IpcClient> {
    const socket = net.createConnection(this.sock);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('error', reject);
    });
    const client = new IpcClient(socket);
    socket.write(JSON.stringify(buildIpcHello(this.token, agentName)) + '\n');
    await client.waitForWelcome(5000);
    return client;
  }

  async stop(): Promise<void> {
    if (this.proc && this.proc.exitCode === null) {
      this.proc.kill('SIGTERM');
      const gone = await this.exited(5000);
      if (gone === null) this.proc.kill('SIGKILL');
    }
    try { fs.rmSync(this.state, { recursive: true, force: true }); } catch { /* gone */ }
  }

  /** Resolves with the exit code, or null if the child was still alive. */
  private exited(timeoutMs: number): Promise<number | null> {
    const child = this.proc;
    if (!child) return Promise.resolve(null);
    if (child.exitCode !== null) return Promise.resolve(child.exitCode);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), timeoutMs);
      child.once('exit', (code) => { clearTimeout(timer); resolve(code); });
    });
  }
}

describe('the per-minute limiter (spec 012, D1 / T5)', () => {
  describe('the shipped default', () => {
    const daemon = new RateLimitedDaemon();
    beforeAll(async () => { await daemon.start(null); });
    afterAll(async () => { await daemon.stop(); });

    it('is the approved 600 calls/min — and the daemon really enforces it', async () => {
      // The default is the one thing this change alters, so it is pinned here:
      // the constant the daemon reads, and the number the running daemon says.
      expect(DEFAULT_RATE_LIMIT_PER_MIN).toBe(APPROVED_LIMIT);
      const client = await daemon.connect();
      for (let i = 0; i <= APPROVED_LIMIT; i++) client.send(`c${i}`, 'browser_snapshot', { tabId: 1 });
      const refusal = await client.waitFor((r) => r.refused, 15_000);
      expect(refusal.error).toMatch(new RegExp(`Rate limit exceeded \\(${APPROVED_LIMIT} calls/min\\)`));
      expect(refusal.ms).toBeLessThan(1000);
      // ...and the count it enforces is the count it reports: exactly
      // APPROVED_LIMIT calls are served, and the next one is the refusal.
      const all = await client.waitForCount(APPROVED_LIMIT + 1, 30_000);
      expect(all.filter((r) => r.refused).length).toBe(1);
      expect(all.filter((r) => !r.refused).length).toBe(APPROVED_LIMIT);
      client.close();
    }, 90_000);

    it('the daemon derives its default from that one constant, and keeps no second copy', () => {
      // The number lives in core/rate-limit.ts. If the daemon ever hard-codes
      // a limit of its own, the constant stops being the source of truth.
      const source = fs.readFileSync(path.join(__dirname, '..', 'mcp-server', 'src', 'daemon.ts'), 'utf8');
      expect(source).toContain("envInt('BC_RATE_LIMIT_PER_MIN', DEFAULT_RATE_LIMIT_PER_MIN, 0)");
      expect(source).not.toMatch(/BC_RATE_LIMIT_PER_MIN',\s*\d/);
      // The refusal wording lives in the core module too, not in the daemon.
      expect(source).not.toContain('calls/min');
    });
  });

  describe('with the limit disabled (BC_RATE_LIMIT_PER_MIN=0)', () => {
    const daemon = new RateLimitedDaemon();
    beforeAll(async () => { await daemon.start(0); });
    afterAll(async () => { await daemon.stop(); });

    it('refuses nothing: 0 is an explicit opt-out', async () => {
      // More calls than the old default of 120/min: with the limiter off they
      // are all admitted (and then fail downstream — no extension here).
      const client = await daemon.connect();
      for (let i = 0; i < 140; i++) client.send(`c${i}`, 'browser_snapshot', { tabId: 1 });
      const results = await client.waitForCount(140, 20_000);
      const refused = results.filter((r) => r.refused);
      expect(refused).toEqual([]);
      expect(results.length).toBe(140);
      client.close();
    }, 40_000);
  });

  describe('with a limit in force', () => {
    const daemon = new RateLimitedDaemon();
    const LIMIT = 5;
    beforeAll(async () => { await daemon.start(LIMIT); });
    afterAll(async () => { await daemon.stop(); });

    it('refuses the overflow with RATE_LIMITED and the same message, in about a millisecond', async () => {
      const client = await daemon.connect();
      for (let i = 0; i < LIMIT + 4; i++) client.send(`c${i}`, 'browser_snapshot', { tabId: 1 });
      const refusal = await client.waitFor((r) => r.refused, 10_000);
      // The code and the seconds-to-reset the agent backs off on...
      expect(refusal.error.startsWith('RATE_LIMITED: ')).toBe(true);
      expect(refusal.error).toMatch(new RegExp(`Rate limit exceeded \\(${LIMIT} calls/min\\)\\. Retry in ~\\d+s\\.`));
      // ...and refused fast: the check happens before the bridge hop, so the
      // page is never made to wait for a call that will not be sent.
      expect(refusal.ms).toBeLessThan(50);
      // The batch reads this exact message to know how long to back off, so
      // the daemon's refusal and the batch's retry pattern stay in step.
      const seconds = Number(RATE_LIMITED_PATTERN.exec(refusal.error)?.[1]);
      expect(seconds).toBeGreaterThanOrEqual(1);
      expect(seconds).toBeLessThanOrEqual(60);
      // The seconds fall as the window wears on, so a retry that waits too
      // little is caught rather than silently refused again.
      await sleep(1500);
      client.send('later', 'browser_snapshot', { tabId: 1 });
      const later = await client.waitFor((r) => r.id === 'later' && r.refused, 10_000);
      const laterSeconds = Number(RATE_LIMITED_PATTERN.exec(later.error)?.[1]);
      expect(laterSeconds).toBeLessThan(seconds);
      // Every refusal, not just the first, is answered fast.
      const all = await client.waitForCount(LIMIT + 4, 20_000);
      const refused = all.filter((r) => r.refused && r.id.startsWith('c'));
      expect(refused.length).toBe(4);
      expect(Math.max(...refused.map((r) => r.ms))).toBeLessThan(50);
      client.close();
    }, 40_000);

    it('a runaway loop is cut off, not queued: the page cannot be frozen by it', async () => {
      // 40 calls against a budget of 5: the limiter admits 5 and refuses the
      // rest. Nothing piles up on the extension's per-tab mutex, so the page
      // stays responsive and the agent gets a coded error instead.
      const client = await daemon.connect();
      for (let i = 0; i < 40; i++) client.send(`c${i}`, 'browser_snapshot', { tabId: 1 });
      const results = await client.waitForCount(40, 20_000);
      const refused = results.filter((r) => r.refused);
      const admitted = results.filter((r) => !r.refused);
      expect(admitted.length).toBe(LIMIT);
      expect(refused.length).toBe(40 - LIMIT);
      // Every refusal is immediate: the runaway loop dies at the limiter.
      expect(Math.max(...refused.map((r) => r.ms))).toBeLessThan(200);
      client.close();
    }, 40_000);

    it('the budget is per client: a noisy client cannot spend another client\'s budget', async () => {
      const noisy = await daemon.connect('noisy');
      for (let i = 0; i < LIMIT; i++) noisy.send(`n${i}`, 'browser_snapshot', { tabId: 1 });
      const quiet = await daemon.connect('quiet');
      quiet.send('q0', 'browser_snapshot', { tabId: 1 });
      // The quiet client's call goes to the bridge (it fails downstream — no
      // extension here), so it is served, not refused.
      const quietAnswer = await quiet.waitFor((r) => r.id === 'q0', 20_000);
      expect(quietAnswer.refused).toBe(false);
      // ...while the noisy one is refused once its own budget is gone.
      noisy.send(`n${LIMIT}`, 'browser_snapshot', { tabId: 1 });
      const refusal = await noisy.waitFor((r) => r.refused, 10_000);
      expect(refusal.refused).toBe(true);
      noisy.close();
      quiet.close();
    }, 40_000);
  });

  describe('when the window ends', () => {
    const daemon = new RateLimitedDaemon();
    beforeAll(async () => { await daemon.start(2, 1_500); });
    afterAll(async () => { await daemon.stop(); });

    it('the budget comes back: the window rolls and the client is served again', async () => {
      const client = await daemon.connect();
      // All three go out together: the window is 1.5 s, so the third call
      // has to arrive inside it to find the budget spent.
      client.send('a', 'browser_snapshot', { tabId: 1 });
      client.send('b', 'browser_snapshot', { tabId: 1 });
      client.send('c', 'browser_snapshot', { tabId: 1 });
      const refusal = await client.waitFor((r) => r.id === 'c', 10_000);
      expect(refusal.refused).toBe(true);
      // Past the window, the client is admitted again.
      await sleep(1_700);
      client.send('d', 'browser_snapshot', { tabId: 1 });
      const after = await client.waitFor((r) => r.id === 'd', 20_000);
      expect(after.refused).toBe(false);
      client.close();
    }, 40_000);
  });
});
