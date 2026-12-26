import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort } from './helpers/free-port.js';
import { ipcAnswers } from '../mcp-server/src/ipc-probe.js';
import {
  createOwnership,
  markSocketOwned,
  publishDaemonInfo,
  releaseOwnedInfo,
  releaseOwnedSocket,
} from '../mcp-server/src/daemon-ownership.js';

/**
 * The IPC socket path and daemon.json belong to the daemon that owns them.
 *
 * A daemon that loses the start race — or one that fails to start at all —
 * must leave a live daemon's files alone. Deleting the socket disconnects
 * every thin client (they connect through it); deleting daemon.json makes
 * those clients believe no daemon exists, so each spawns the next competitor.
 * Together they turn one failed start into a spawn loop.
 *
 * The daemon the fixture starts is the REAL compiled daemon, because the bug
 * lives in how the daemon answers a probe: it destroys a connection that
 * sends a frame its validation rejects, without replying. A stand-in server
 * that answers every frame would hide exactly that.
 *
 * These tests run the daemon as a subprocess (it calls process.exit on
 * failure) against a throwaway BC_STATE_DIR, so the user's own
 * ~/.browser-controller is untouched.
 */

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DAEMON = path.join(ROOT, 'mcp-server', 'dist', 'daemon.js');
/** A pid that is not running: the lock that names it looks stale. */
const DEAD_PID = 2_147_483_646;

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function tempStateDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-own-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** dev/ino of a path, so a replaced file can be told from the original. */
function identity(path: string): { dev: number; ino: number } | null {
  try {
    const st = fs.lstatSync(path);
    return { dev: st.dev, ino: st.ino };
  } catch {
    return null;
  }
}

function startDaemon(stateDir: string, port: number): { child: ChildProcess; stderr: () => string } {
  const child = spawn(process.execPath, [DIST_DAEMON], {
    env: { ...process.env, BC_STATE_DIR: stateDir, WS_PORT: String(port) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  child.stderr?.on('data', (chunk) => { err += chunk.toString(); });
  cleanups.push(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } });
  return { child, stderr: () => err };
}

/** Resolve with the exit code, or false when the daemon is still running. */
function waitForExit(child: ChildProcess, timeoutMs: number): Promise<number | null | false> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once('exit', (code) => { clearTimeout(timer); resolve(code); });
  });
}

/**
 * Start a daemon and wait until it is up. The daemon logs "listening." from
 * inside the event that fires once its IPC socket is bound and its metadata
 * published, and the SIGTERM handler is installed before that — so a signal
 * sent after the line is never delivered to a process that ignores it.
 */
async function startReadyDaemon(stateDir: string, port: number): Promise<{ child: ChildProcess; stderr: () => string }> {
  const started = startDaemon(stateDir, port);
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && !started.stderr().includes('listening.')) {
    if (started.child.exitCode !== null) break;
    await sleep(100);
  }
  if (!started.stderr().includes('listening.')) {
    throw new Error(`the daemon never came up: ${started.stderr().slice(-300)}`);
  }
  return started;
}

/**
 * Make the runtime lock look stale, the way a wrong judgement would: a dead
 * pid in an old lock file. This is what let a competitor start while a live
 * daemon was serving the socket.
 */
function makeLockLookStale(stateDir: string): void {
  const lockFile = path.join(stateDir, 'daemon.lock');
  fs.writeFileSync(lockFile, JSON.stringify({ pid: DEAD_PID, startedAt: 1 }), { mode: 0o600 });
  const when = new Date(Date.now() - 60_000);
  fs.utimesSync(lockFile, when, when);
}

describe('the IPC probe detects a live daemon', () => {
  it('answers for the socket of a running daemon', async () => {
    const stateDir = tempStateDir();
    const socketPath = path.join(stateDir, 'daemon.sock');
    await startReadyDaemon(stateDir, await freePort());

    // The probe frame must be one the daemon ANSWERS: it destroys a
    // connection that sends a frame its validation rejects, silently.
    await expect(ipcAnswers(socketPath)).resolves.toBe(true);
  }, 40_000);
});

describe('daemon ownership of the shared IPC socket and info file', () => {
  it('a daemon that fails to start leaves another daemon\'s socket and info file alone', async () => {
    const stateDir = tempStateDir();
    const socketPath = path.join(stateDir, 'daemon.sock');
    const infoFile = path.join(stateDir, 'daemon.json');
    const owner = await startReadyDaemon(stateDir, await freePort());
    const socketBefore = identity(socketPath);
    const infoBefore = fs.readFileSync(infoFile, 'utf8');

    // A competitor gets past the lock (the judgement that used to let it
    // through) and then fails on the bridge port.
    makeLockLookStale(stateDir);
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => blocker.close());
    const port = (blocker.address() as net.AddressInfo).port;

    const competitor = startDaemon(stateDir, port);
    const code = await waitForExit(competitor.child, 20_000);
    expect(code).not.toBe(0);
    expect(competitor.stderr()).toMatch(/Cannot listen/);

    expect(identity(socketPath)).toEqual(socketBefore);
    expect(fs.readFileSync(infoFile, 'utf8')).toBe(infoBefore);
    await expect(ipcAnswers(socketPath)).resolves.toBe(true);
    expect(owner.stderr()).toContain('listening.');
  }, 60_000);

  it('a daemon refuses to take over an IPC socket that a live daemon is serving', async () => {
    const stateDir = tempStateDir();
    const socketPath = path.join(stateDir, 'daemon.sock');
    const infoFile = path.join(stateDir, 'daemon.json');
    await startReadyDaemon(stateDir, await freePort());
    const socketBefore = identity(socketPath);
    const infoBefore = fs.readFileSync(infoFile, 'utf8');

    // Same stolen lock, but this competitor finds its port free: it gets as
    // far as the IPC socket, and must refuse to take over a live daemon's.
    makeLockLookStale(stateDir);
    const competitor = startDaemon(stateDir, await freePort());
    const code = await waitForExit(competitor.child, 20_000);
    expect(code).not.toBe(0);
    expect(competitor.stderr()).toMatch(/refusing to take it over/);

    expect(identity(socketPath)).toEqual(socketBefore);
    expect(fs.readFileSync(infoFile, 'utf8')).toBe(infoBefore);
    await expect(ipcAnswers(socketPath)).resolves.toBe(true);
  }, 60_000);

  it('a competitor that finds the lock held exits without touching anything', async () => {
    const stateDir = tempStateDir();
    const socketPath = path.join(stateDir, 'daemon.sock');
    const infoFile = path.join(stateDir, 'daemon.json');
    await startReadyDaemon(stateDir, await freePort());
    const socketBefore = identity(socketPath);
    const infoBefore = fs.readFileSync(infoFile, 'utf8');

    // A healthy lock: the competitor loses the start race and leaves.
    const competitor = startDaemon(stateDir, await freePort());
    const code = await waitForExit(competitor.child, 20_000);
    expect(code).toBe(0);
    expect(competitor.stderr()).toMatch(/lock is held by live process/);

    expect(identity(socketPath)).toEqual(socketBefore);
    expect(fs.readFileSync(infoFile, 'utf8')).toBe(infoBefore);
  }, 60_000);

  it('an aged lock of a live daemon is judged held, not stale', async () => {
    const stateDir = tempStateDir();
    const socketPath = path.join(stateDir, 'daemon.sock');
    const infoFile = path.join(stateDir, 'daemon.json');
    await startReadyDaemon(stateDir, await freePort());
    const socketBefore = identity(socketPath);
    const infoBefore = fs.readFileSync(infoFile, 'utf8');

    // Past the startup grace the lock is judged by the IPC probe alone: the
    // live daemon's own pid in a lock file that looks old. With a probe that
    // no daemon answers, this judgement came out "stale" and the competitor
    // stole the socket.
    const lockFile = path.join(stateDir, 'daemon.lock');
    const holder = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    const when = new Date(Date.now() - 60_000);
    fs.utimesSync(lockFile, when, when);
    expect(holder.pid).toBeGreaterThan(0);

    const competitor = startDaemon(stateDir, await freePort());
    const code = await waitForExit(competitor.child, 20_000);
    expect(code).toBe(0);
    expect(competitor.stderr()).toMatch(/lock is held by live process/);

    expect(identity(socketPath)).toEqual(socketBefore);
    expect(fs.readFileSync(infoFile, 'utf8')).toBe(infoBefore);
  }, 60_000);

  it('a daemon that owns the socket removes it when it stops', async () => {
    const stateDir = tempStateDir();
    const socketPath = path.join(stateDir, 'daemon.sock');
    const { child } = await startReadyDaemon(stateDir, await freePort());
    expect(fs.existsSync(socketPath)).toBe(true);

    child.kill('SIGTERM');
    const code = await waitForExit(child, 20_000);
    expect(code).toBe(0);
    expect(fs.existsSync(socketPath)).toBe(false);
  }, 60_000);

  it('does not remove a socket file that was replaced after this daemon bound it', () => {
    const stateDir = tempStateDir();
    const socketPath = path.join(stateDir, 'daemon.sock');
    fs.writeFileSync(socketPath, 'first');
    const ownership = createOwnership();
    markSocketOwned(socketPath, ownership);

    // Somebody else replaced the file at the same path.
    fs.unlinkSync(socketPath);
    fs.writeFileSync(socketPath, 'second');

    releaseOwnedSocket(socketPath, ownership);
    expect(fs.existsSync(socketPath)).toBe(true);
    expect(fs.readFileSync(socketPath, 'utf8')).toBe('second');
  });

  it('does not remove a daemon.json that was replaced after this daemon wrote it', () => {
    const stateDir = tempStateDir();
    const infoPath = path.join(stateDir, 'daemon.json');
    const socketPath = path.join(stateDir, 'daemon.sock');
    const ownership = createOwnership();
    publishDaemonInfo(infoPath, socketPath, ownership, {
      port: 7225, host: '127.0.0.1', startedAt: Date.now(), version: '0.0.0',
    });

    // Somebody else replaced the metadata at the same path — the way the
    // daemon publishes it (write beside, rename over).
    const tmp = `${infoPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ pid: 4242 }));
    fs.renameSync(tmp, infoPath);

    releaseOwnedInfo(infoPath, ownership);
    expect(fs.existsSync(infoPath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(infoPath, 'utf8')).pid).toBe(4242);
  });
});
