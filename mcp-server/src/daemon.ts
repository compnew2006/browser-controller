#!/usr/bin/env node
/**
 * Daemon (plan task 1.0) — single long-running process.
 *
 * Owns two things:
 *   1. The extension-facing WebSocket server on 127.0.0.1:WS_PORT (only one
 *      process may own it — fixing the "two agents fighting over 7225" bug).
 *   2. An IPC socket (AF_UNIX / Windows named pipe) that any number of thin
 *      MCP clients (node mcp-server/dist/index.js) connect to.
 *
 * The daemon does NOT speak MCP. It multiplexes {tool, params} calls between
 * clients and the single extension, tagging each with a per-client sessionId so
 * the extension can enforce per-agent tab locks (2.2) and per-tab mutex queues
 * (2.1).
 *
 * Auth (task 3.1): every IPC client must send the token from loadOrCreateToken()
 * in its `hello` frame; connections without a valid token are dropped.
 */
import net from 'node:net';
import { ERROR_CODES, formatError } from './core/error-codes.js';
import { DEFAULT_RATE_LIMIT_PER_MIN, DEFAULT_RATE_LIMIT_WINDOW_MS, rateLimitMessage } from './core/rate-limit.js';
import { createLogger, newCorrelationId, runWithCorrelationId } from './core/logger.js';
import http from 'node:http';
import path from 'node:path';
import {
  APP_VERSION,
  DEFAULT_WS_HOST,
  DEFAULT_WS_PORT,
  DAEMON_INFO_FILE,
  DaemonLockHeldError,
  acquireDaemonLock,
  releaseDaemonLock,
  ENROLLMENT_FILE,
  IPC_SOCKET_PATH,
  STATE_DIR,
  TOKEN_FILE,
  envInt,
  loadOrCreateEnrollment,
  loadOrCreateToken,
  prepareSecretDirectory,
  type IpcClientMessage,
  type IpcDaemonMessage,
} from './daemon-config.js';
import {
  claimIpcSocketPath,
  createOwnership,
  markSocketOwned,
  releaseOwnedInfo,
  releaseOwnedSocket,
  publishDaemonInfo,
} from './daemon-ownership.js';
import {
  DAEMON_INSTANCE_ID,
  OLDER_CLIENT_IPC_REASON,
  buildIpcWelcome,
  buildSessionId,
  validateIpcHandshake,
} from './protocol/index.js';
import { ExtensionBridge } from './bridge.js';
import { createDaemonBridge } from './daemon-bridge.js';
import { forwardUserControlToSession } from './bridge-user-control.js';
import { isActivityContextFrame, isBatchFinishedFrame } from './protocol/frames.js';
import { isKnownWireTool } from './protocol/wire-tools.js';
import { checkPresentedToken } from './daemon-auth.js';
import { routeTaskInternalAction } from './tasks/internal-action-route.js';
import { armIpcHelloTimer } from './ipc-hello-timer.js';
import { isIpcClientMessage } from './ipc-frame-validation.js';
import { VaultService, type VaultTransport } from './vault/service.js';
import { routeVaultAwareCall } from './vault/daemon-routing.js';
import { MemoryService } from './memory/service.js';
import { isMemoryTool, routeMemoryToolCall } from './memory/policy-tool-route.js';
import { observeAfterReply, withSafeReminder } from './daemon-memory.js';

const SERVER_NAME = 'browser-controller-daemon';
const log = createLogger(SERVER_NAME);

interface IpcClient {
  socket: net.Socket;
  sessionId: string;
  /** Human-readable name of the connected agent (Cursor, Claude, …), for UI. */
  agentName: string;
  connectedAt: number;
  /** in-flight calls keyed by the client-local id the client sent. */
  pending: Map<string, { tool: string; daemonCallId: string; controller: AbortController }>;
  /** Missed heartbeat pongs — daemon evicts at HEARTBEAT_MAX_MISSED. */
  missedPongs: number;
  /** Tool calls remaining in the current 60s rate-limit window. */
  rateBudget: number;
  /** Epoch ms when the current rate-limit window started. */
  rateWindowStart: number;
}

/** Heartbeat cadence for IPC clients. Without this, half-open sockets (IDE
 *  killed without a graceful FIN) linger in `clients` for minutes until the OS
 *  finally delivers `close` — which is what produced the "14 zombie agents"
 *  symptom in the popup. Override via env for tests (fast eviction). */
const HEARTBEAT_INTERVAL_MS = envInt('BC_HEARTBEAT_MS', 15_000);
const HEARTBEAT_MAX_MISSED = envInt('BC_HEARTBEAT_MAX_MISSED', 3);

/**
 * Per-session tool-call budget. The number, the window, the refusal message
 * and the pattern that reads it back live in core/rate-limit.ts, next to the
 * measurement that chose them. The budget is spent per client connection —
 * internal task actions are the daemon's own routes, not tool calls, and are
 * not counted.
 */
const RATE_LIMIT_WINDOW_MS = envInt('BC_RATE_LIMIT_WINDOW_MS', DEFAULT_RATE_LIMIT_WINDOW_MS, 1000);
// min 0: 0 disables the limiter (documented opt-out for tests / power users).
const RATE_LIMIT_PER_MIN = envInt('BC_RATE_LIMIT_PER_MIN', DEFAULT_RATE_LIMIT_PER_MIN, 0);
// An IPC socket that sends no valid hello within this grace is destroyed (F1-2).
const IPC_HELLO_GRACE_MS = envInt('BC_IPC_HELLO_MS', 10_000, 1);
// How long a call waits for the extension right after the start or a drop (0: the plain 5 s wait).
const RECONNECT_WAIT_MS = envInt('BC_RECONNECT_WAIT_MS', 15_000, 0);
export const MAX_IPC_LINE_BYTES = envInt('BC_MAX_IPC_LINE_BYTES', 1_000_000, 1024);

class Daemon {
  private bridge!: ExtensionBridge;
  private vaultService!: VaultService;
  private memory!: MemoryService;
  private ipcServer: net.Server | null = null;
  private clients = new Map<net.Socket, IpcClient>();
  /** daemon-global call id counter -> { client, clientId } to route the reply. */
  private pendingCalls = new Map<string, { client: IpcClient; clientId: string }>();
  private sessionIdCounter = 0;
  /**
   * Monotonic per-daemon call sequence. `Date.now()` alone collided when two
   * clients sent the same local msg.id within one millisecond — the second
   * pendingCalls.set() overwrote the first and one client received the other's
   * result.
   */
  private callSeq = 0;
  private token!: string;
  private enrollmentSecret!: string;
  private startedAt = Date.now();
  /** Heartbeat timer — evicts half-open IPC sockets (see startHeartbeat). */
  private heartbeatTimer: NodeJS.Timeout | null = null;
  /** What shared state this daemon owns — see daemon-ownership.ts. */
  private ownership = createOwnership();

  private async initialize(): Promise<void> {
    this.token = loadOrCreateToken().token;
    // Enrollment secret gates the HTTP endpoints (especially /pair, which hands
    // out the auth token). See SECURITY.md "First-contact TOFU window".
    this.enrollmentSecret = loadOrCreateEnrollment().secret;
    // Forward the token + enrollment secret to the bridge so the WS upgrade
    // (challenge-response authentication) and HTTP endpoints (signed challenge,
    // request proof, and response proof) are all enforced by the bridge.
    // The factory also wires the task-answer receiver and restores the
    // pending questions, before the bridge starts listening.
    this.bridge = await createDaemonBridge({
      token: this.token,
      enrollmentSecret: this.enrollmentSecret,
      reconnectWaitMs: RECONNECT_WAIT_MS,
      sessionRoster: () => [...this.clients.values()].map((client) => client.sessionId),
      onUserControl: (event) => forwardUserControlToSession(this.clients.values(), event, (client, msg) => this.sendToClient(client, msg)),
    });
    const vaultTransport: VaultTransport = {
      getBrowserContext: async (sessionId) => this.bridge.vaultTransport.getBrowserContext(sessionId),
      callVaultAction: (action, params, sessionId, signal, agentName) => this.bridge.vaultTransport.callAction(action, params, sessionId, signal, agentName),
      closeCard: (connectionId, params, sessionId) => this.bridge.vaultTransport.closeCard(connectionId, params, sessionId),
    };
    this.vaultService = new VaultService(STATE_DIR, vaultTransport, (sessionId) => this.isSessionLive(sessionId));
    this.bridge.vaultTransport.setService(this.vaultService);
    this.memory = new MemoryService({
      memoryDir: path.join(STATE_DIR, 'memory'),
      vault: this.vaultService,
      connection: (sessionId) => this.bridge.vaultTransport.getBrowserContext(sessionId),
    });
  }

  private isSessionLive(sessionId: string): boolean {
    return [...this.clients.values()].some((client) => client.sessionId === sessionId && !client.socket.destroyed);
  }

  async start(): Promise<void> {
    prepareSecretDirectory(true);
    await acquireDaemonLock();

    try {
      await this.initialize();
      // 1) extension-facing WS server (task 1.0).
      await this.bridge.start();
      this.bridge.registerHttpHandler((req, url) => this.handleHttp(req, url));

      // 2) IPC server for thin MCP clients.
      // Claim the socket path first: a socket a live daemon is serving must not
      // be taken over, and a leftover from a crashed daemon must be replaced.
      await claimIpcSocketPath(IPC_SOCKET_PATH);
      this.ipcServer = this.createIpcServer();
      this.heartbeatTimer = this.startHeartbeat();

      log.info(`auth token at ${TOKEN_FILE}`);
      log.info(`enrollment secret stored at ${ENROLLMENT_FILE}`);

      const shutdown = (sig: string) => {
        log.info(`${sig} received, shutting down`);
        this.stop();
        process.exit(0);
      };
      process.on('SIGINT', () => shutdown('SIGINT'));
      process.on('SIGTERM', () => shutdown('SIGTERM'));
    } catch (err) {
      this.stop();
      throw err;
    }
  }

  private createIpcServer(): net.Server {
    const server = net.createServer((socket) => this.handleNewClient(socket));

    // The socket path was claimed in start() (a live daemon's socket is never
    // taken over). This daemon owns the path from the moment it binds it — and
    // it publishes its metadata only then: a daemon that fails to bind must
    // not replace a live daemon's daemon.json.
    server.on('listening', () => {
      markSocketOwned(IPC_SOCKET_PATH, this.ownership);
      try {
        this.writeDaemonInfo();
      } catch (err) {
        log.error('Fatal: could not publish daemon.json —', err);
        this.stop();
        process.exit(1);
      }
      // Logged only now: the IPC socket is bound and the metadata published.
      log.info(`listening. WS=${DEFAULT_WS_HOST}:${DEFAULT_WS_PORT} IPC=${IPC_SOCKET_PATH}`);
    });

    server.listen(IPC_SOCKET_PATH);
    server.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        log.error(`IPC socket in use (${IPC_SOCKET_PATH}). Another daemon running?`);
      } else {
        log.error('IPC server error:', err.message);
      }
      process.exit(1);
    });
    return server;
  }

  private handleNewClient(socket: net.Socket): void {
    let authed = false;
    let client: IpcClient | null = null;
    let buf = '';

    const safeSend = (msg: IpcDaemonMessage) => {
      try {
        socket.write(JSON.stringify(msg) + '\n');
      } catch {
        // socket gone — ignore
      }
    };

    socket.setEncoding('utf8');
    const disarmHelloTimer = armIpcHelloTimer(socket, IPC_HELLO_GRACE_MS, () => {
      log.warn(`IPC socket sent no hello within ${IPC_HELLO_GRACE_MS} ms; closing it`);
    });
    // Enable TCP keepalive so the kernel surfaces half-open sockets faster
    // (e.g. IDE killed mid-session). This complements the application-level
    // heartbeat below.
    socket.setKeepAlive(true, 30_000);
    socket.on('data', (chunk: string) => {
      buf += chunk;
      if (Buffer.byteLength(buf, 'utf8') > MAX_IPC_LINE_BYTES) {
        safeSend({ kind: 'denied', ok: false, reason: `ipc line too large (max ${MAX_IPC_LINE_BYTES} bytes)` });
        socket.destroy();
        return;
      }
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        if (Buffer.byteLength(line, 'utf8') > MAX_IPC_LINE_BYTES) {
          safeSend({ kind: 'denied', ok: false, reason: `ipc line too large (max ${MAX_IPC_LINE_BYTES} bytes)` });
          socket.destroy();
          return;
        }
        let msg: unknown;
        try {
          msg = JSON.parse(line);
        } catch {
          safeSend({ kind: 'denied', ok: false, reason: 'malformed json line' });
          continue;
        }
        if (!isIpcClientMessage(msg) || (msg.kind === 'call' && client?.pending.has(msg.id))) {
          socket.destroy();
          return;
        }

        if (!authed) {
          if (msg.kind !== 'hello') {
            safeSend({ kind: 'denied', ok: false, reason: 'first frame must be hello' });
            socket.destroy();
            return;
          }
          if (!checkPresentedToken(msg.token, this.token)) {
            safeSend({ kind: 'denied', ok: false, reason: 'invalid token' });
            socket.destroy();
            return;
          }
          // A client from before 3.0 (no tools-v3) is refused with the reason to restart it.
          const check = validateIpcHandshake(msg, OLDER_CLIENT_IPC_REASON);
          if (!check.ok) {
            safeSend({ kind: 'denied', ok: false, reason: check.reason || 'Unsupported protocol.' });
            socket.destroy();
            return;
          }
          authed = true;
          disarmHelloTimer();
          const name = msg.agentName || 'agent';
          const sessionId = buildSessionId(DAEMON_INSTANCE_ID, ++this.sessionIdCounter);
          // Replace stale same-name sessions, but keep live siblings; each
          // retains its own session ID and tab ownership.
          for (const [existingSocket, existing] of this.clients) {
            if (existing.agentName !== name) continue;
            const stale = existing.missedPongs >= HEARTBEAT_MAX_MISSED;
            if (stale) {
              log.warn(`replacing dead client ${existing.sessionId} (${name}, ${existing.missedPongs} missed pongs)`);
              existingSocket.destroy();
              this.clients.delete(existingSocket);
            } else {
              log.warn(`co-existing session ${existing.sessionId} (${name}, missedPongs=${existing.missedPongs}) — new connection accepted as ${sessionId}`);
            }
          }
          client = {
            socket,
            sessionId,
            agentName: name,
            connectedAt: Date.now(),
            pending: new Map(),
            missedPongs: 0,
            rateBudget: RATE_LIMIT_PER_MIN,
            rateWindowStart: Date.now(),
          };
          this.clients.set(socket, client);
          safeSend(buildIpcWelcome(client.sessionId, { memoryAdmin: true }));
          log.info(`client connected: ${client.sessionId} (${client.agentName})`);
          continue;
        }

        // Heartbeat reply — reset the miss counter. No further action.
        if (msg.kind === 'pong' && client) {
          client.missedPongs = 0;
          continue;
        }

        if (msg.kind === 'memory-admin' && client) {
          void this.memory.adminFromWire(msg).then(safeSend);
          continue;
        }

        if (msg.kind === 'call' && client) {
          const cid = typeof msg.cid === 'string' && /^[a-z0-9]{8}$/u.test(msg.cid) ? msg.cid : newCorrelationId();
          const caller = client;
          runWithCorrelationId(cid, () => this.routeCall(caller, { ...msg, cid })).catch(() => {
            safeSend({ kind: 'result', id: msg.id, cid, success: false, error: formatError(ERROR_CODES.INTERNAL_ERROR, 'the result could not be safely returned; the action may have run, so check the page before retrying') });
          });
        }
      }
    });

    socket.on('close', () => {
      if (client) {
        log.info(`client disconnected: ${client.sessionId} (${client.agentName})`);
        // CANCEL this client's in-flight calls (audit C2). Previously this only
        // deleted the tracking entry, leaving the bridge awaiting a WS reply —
        // so a non-idempotent action (click/type) kept running after the agent
        // was evicted. Aborting the controller makes the bridge reject the
        // pending promise, halting retries too.
        for (const [, entry] of client.pending) {
          this.pendingCalls.delete(entry.daemonCallId);
          try { entry.controller.abort(); } catch { /* already settled */ }
        }
        // Lock ownership uses the unique session id. Releasing exactly this
        // session cannot affect a same-name sibling that is still connected.
        this.bridge.sendControl('releaseSession', {
          sessionId: client.sessionId,
          agentName: client.agentName,
        });
        this.vaultService.endSession(client.sessionId);
        this.clients.delete(socket);
      }
    });

    socket.on('error', () => {
      // logged via close; swallow to avoid uncaught
    });
  }

  /**
   * Heartbeat loop: every HEARTBEAT_INTERVAL_MS, ping every IPC client and
   * count missed pongs. A client that hasn't replied HEARTBEAT_MAX_MISSED times
   * in a row is treated as dead (half-open socket — e.g. IDE killed without a
   * graceful FIN) and evicted. `socket.destroy()` fires the existing `close`
   * cleanup, so we don't duplicate the teardown logic.
   */
  private startHeartbeat(): NodeJS.Timeout {
    return setInterval(() => {
      for (const [socket, client] of this.clients) {
        client.missedPongs++;
        if (client.missedPongs >= HEARTBEAT_MAX_MISSED) {
          log.warn(`evicting dead client ${client.sessionId} (${client.agentName}) — ${client.missedPongs} missed pongs`);
          socket.destroy();
          continue;
        }
        try {
          socket.write(JSON.stringify({ kind: 'ping' }) + '\n');
        } catch {
          // write failure → close will fire
        }
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  private async routeCall(client: IpcClient, msg: IpcClientMessage & { kind: 'call' }): Promise<void> {
    if (msg.kind !== 'call') return;
    if (msg.activityContext && isBatchFinishedFrame(msg.activityContext)) {
      this.sendToClient(client, { kind: 'result', id: msg.id, cid: msg.cid, success: true, result: { notifiedConnections: this.bridge.activityBatchParticipants.finish(client.sessionId, msg.activityContext) } });
      return;
    }
    if (!isKnownWireTool(msg.tool)) {
      this.sendToClient(client, { kind: 'result', id: msg.id, cid: msg.cid, success: false, error: formatError(ERROR_CODES.UNKNOWN_TOOL, String(msg.tool).slice(0, 80)) });
      return;
    }

    const taskOutcome = routeTaskInternalAction(this.bridge, client.sessionId, msg.tool, msg.params);
    if (taskOutcome) {
      this.sendToClient(client, { kind: 'result', id: msg.id, cid: msg.cid, ...taskOutcome });
      return;
    }

    // Rate limit (per client connection, fixed window: BC_RATE_LIMIT_WINDOW_MS). Refuse the call outright when
    // the budget is exhausted — no AbortController, no bridge hop, no per-tab
    // mutex consumed. The agent reads the error (including seconds-to-reset) and
    // backs off. 0 budget => unlimited (lets tests / power users opt out).
    if (RATE_LIMIT_PER_MIN > 0) {
      const now = Date.now();
      if (now - client.rateWindowStart >= RATE_LIMIT_WINDOW_MS) {
        client.rateWindowStart = now;
        client.rateBudget = RATE_LIMIT_PER_MIN;
      }
      if (client.rateBudget <= 0) {
        const retryInMs = RATE_LIMIT_WINDOW_MS - (now - client.rateWindowStart);
        const retryInSec = Math.max(1, Math.ceil(retryInMs / 1000));
        this.sendToClient(client, {
          kind: 'result', id: msg.id, cid: msg.cid,
          success: false,
          error: formatError(ERROR_CODES.RATE_LIMITED, rateLimitMessage(RATE_LIMIT_PER_MIN, retryInSec)),
        });
        return;
      }
      client.rateBudget--;
    }

    const daemonCallId = `c${Date.now().toString(36)}-${++this.callSeq}-${msg.id}`;
    // One AbortController per call so the close handler can cancel in-flight
    // work when this client is evicted (heartbeat) or replaced (dedup). Without
    // this, a non-idempotent action (click/type) keeps running after the
    // originating agent was declared dead (audit C2).
    const controller = new AbortController();
    client.pending.set(msg.id, { tool: msg.tool, daemonCallId, controller });
    this.pendingCalls.set(daemonCallId, { client, clientId: msg.id });

    // The bridge forwards sessionId as a top-level WS field, never in params;
    // the extension's tab-lock layer uses that field for ownership (audit M1).
    try {
      const memoryCall = this.memory.beginCall(client.sessionId, msg.tool);
      const outcome = isMemoryTool(msg.tool)
        ? await routeMemoryToolCall(msg.tool, this.memory, this.bridge, client.sessionId, client.agentName, msg.params, controller.signal, (value) => this.vaultService.sanitizeForSession(client.sessionId, value, msg.tool))
        : await routeVaultAwareCall({
          bridge: this.bridge,
          vaultService: this.vaultService,
          sessionId: client.sessionId,
          agentName: client.agentName,
          tool: msg.tool,
          params: msg.params,
          signal: controller.signal,
          observe: memoryCall.observe,
          activityContext: msg.activityContext && isActivityContextFrame(msg.activityContext) ? msg.activityContext : undefined,
        });
      const { observation, ...agentOutcome } = outcome;
      const memoryOutcome = { sessionId: client.sessionId, tool: msg.tool, params: msg.params, daemonCallId, result: agentOutcome.result, observation, ...(agentOutcome.success ? {} : { error: agentOutcome.error }) };
      if (agentOutcome.success) agentOutcome.result = await withSafeReminder(this.memory, memoryCall, memoryOutcome);
      this.sendToClient(client, { kind: 'result', id: msg.id, cid: msg.cid, ...agentOutcome });
      observeAfterReply(this.memory, memoryCall, memoryOutcome);
    } catch {
      this.sendToClient(client, {
        kind: 'result', id: msg.id, cid: msg.cid,
        success: false,
        error: formatError(ERROR_CODES.INTERNAL_ERROR, 'the result could not be safely returned; the action may have run, so check the page before retrying'),
      });
    } finally {
      client.pending.delete(msg.id);
      this.pendingCalls.delete(daemonCallId);
    }
  }

  private sendToClient(client: IpcClient, msg: IpcDaemonMessage): void {
    try {
      client.socket.write(JSON.stringify(msg) + '\n');
    } catch {
      // socket gone
    }
  }

  /**
   * HTTP handler for the popup (bridge delegates GETs here). Two routes:
   *   GET /pair   → { token }           (lets the extension auto-pair, no fs)
   *   GET /status → { extension, agents }   (popup shows connection + agents)
   * Both are localhost-only (the bridge only listens on localhost).
   */
  private handleHttp(_req: http.IncomingMessage, url: URL): unknown {
    const path = url.pathname;
    if (path === '/pair') {
      return { token: this.token };
    }
    if (path === '/kill') {
      // Manual disconnect from the popup. GET because the bridge rejects
      // non-GET methods (bridge.ts) and there's no reason to widen it.
      const sid = url.searchParams.get('sessionId');
      if (!sid) return { ok: false, error: 'sessionId query param required' };
      const victim = Array.from(this.clients.values()).find((c) => c.sessionId === sid);
      if (!victim) return { ok: false, error: 'session not found' };
      // destroy() fires `close`, which runs the existing cleanup (fail in-flight
      // calls, delete from the map) — no duplicated teardown.
      log.warn(`/kill evicting ${victim.sessionId} (${victim.agentName}) by popup request`);
      victim.socket.destroy();
      return { ok: true, killed: sid };
    }
    if (path === '/status') {
      return {
        extension: { connected: this.bridge.isConnected(), since: null },
        agents: this.agents(),
        uptimeMs: Date.now() - this.startedAt,
        // Lets lifecycle tools confirm a pid really is this daemon.
        pid: process.pid,
      };
    }
    return undefined; // bridge returns 404
  }

  /** Snapshot of connected agents, for the popup UI. */
  agents(): Array<{ sessionId: string; name: string; connectedAt: number }> {
    return Array.from(this.clients.values()).map((c) => ({
      sessionId: c.sessionId,
      name: c.agentName,
      connectedAt: c.connectedAt,
    }));
  }

  private writeDaemonInfo(): void {
    publishDaemonInfo(DAEMON_INFO_FILE, IPC_SOCKET_PATH, this.ownership, {
      port: DEFAULT_WS_PORT, host: DEFAULT_WS_HOST, startedAt: this.startedAt, version: APP_VERSION,
    });
  }

  /** @internal exposed for tests: number of connected MCP clients. */
  clientCount(): number {
    return this.clients.size;
  }

  stop(): void {
    this.vaultService?.lockAll();
    this.bridge?.stop();
    // Shared state is removed only when this daemon owns it: a daemon that
    // lost the start race must not delete a live daemon's socket or info file.
    // The socket goes before the server closes, because Node removes the path
    // itself on close — without an ownership check.
    releaseOwnedSocket(IPC_SOCKET_PATH, this.ownership);
    releaseOwnedInfo(DAEMON_INFO_FILE, this.ownership);
    this.ipcServer?.close();
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.clients.forEach((c) => c.socket.destroy());
    this.clients.clear();
    releaseDaemonLock();
  }
}

async function main(): Promise<void> {
  const daemon = new Daemon();
  await daemon.start();
}

main().catch((err) => {
  // Several thin clients that find no daemon each start one; all but the
  // first lose the lock. That is the normal end of a start race, not a
  // failure: one line, exit 0, and the clients connect to the winner.
  if (err instanceof DaemonLockHeldError) {
    log.info(`${err.message}; this daemon exits and clients use that one`);
    process.exit(0);
  }
  log.error('Fatal:', err);
  process.exit(1);
});

export { Daemon };
