#!/usr/bin/env node
/**
 * Explicit lifecycle CLI for the single authoritative Browser Controller daemon.
 * MCP clients may still auto-start it, but deployment/restart should use these
 * commands so only this process manager is responsible for the runtime.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = path.join(root, 'mcp-server', 'dist', 'daemon.js');
const stateDir = process.env.BC_STATE_DIR || path.join(os.homedir(), '.browser-controller');
const infoFile = path.join(stateDir, 'daemon.json');
const daemonConfigModule = path.join(root, 'mcp-server', 'dist', 'daemon-config.js');
const bridgeAuthModule = path.join(root, 'mcp-server', 'dist', 'bridge-auth.js');
const buildMissingMessage = 'daemon build missing; run `npm run build` first';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function readInfo() {
  try { return JSON.parse(fs.readFileSync(infoFile, 'utf8')); } catch { return null; }
}
/** EPERM means the process exists under another user, so only ESRCH is dead. */
function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}
function enrollmentSecret() {
  try { return JSON.parse(fs.readFileSync(path.join(stateDir, 'enrollment.json'), 'utf8')).secret || null; } catch { return null; }
}
/** GET /status only after the recorded daemon proves its identity; null otherwise. */
async function daemonStatus(info, timeoutMs = 1500) {
  const secret = enrollmentSecret();
  if (!info?.port || !secret) return null;
  try {
    const { authenticatedHttpGet } = await import(pathToFileURL(bridgeAuthModule).href);
    const response = await authenticatedHttpGet(
      `http://${info.host || '127.0.0.1'}:${info.port}`,
      '/status',
      secret,
      { signal: AbortSignal.timeout(timeoutMs) },
    );
    return response.ok ? JSON.parse(response.body) : null;
  } catch {
    return null;
  }
}
/**
 * Does a Browser Controller daemon answer on the IPC socket? (Any protocol
 * frame back proves it.)
 *
 * The frame must be one the daemon ANSWERS: it destroys a connection that
 * sends a frame its validation rejects, without replying, so the made-up
 * 'probe' kind made a live daemon look dead. 'pong' is a valid client frame
 * and the daemon answers any valid first frame that is not 'hello' with
 * {kind:"denied", reason:"first frame must be hello"}.
 */
function ipcAnswers(socketPath, timeoutMs = 1500) {
  if (!socketPath) return Promise.resolve(false);
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; clearTimeout(t); sock.destroy(); resolve(v); } };
    const sock = net.createConnection(socketPath);
    const t = setTimeout(() => finish(false), timeoutMs);
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write(JSON.stringify({ kind: 'pong' }) + '\n'));
    sock.on('data', (c) => {
      buf += c;
      const line = buf.split('\n')[0];
      try { const msg = JSON.parse(line); finish(!!msg && typeof msg.kind === 'string'); } catch { /* wait for the rest */ }
    });
    sock.on('error', () => finish(false));
    sock.on('close', () => finish(false));
  });
}
/**
 * Is the pid in daemon.json really the daemon? A live pid alone is not proof
 * (pids are reused; the file can be stale): the daemon itself must answer —
 * its /status reports its pid; an older daemon without that field must at
 * least answer on the recorded IPC socket.
 */
async function live(info) {
  if (!pidAlive(info?.pid)) return false;
  const status = await daemonStatus(info);
  if (status && typeof status.pid === 'number') return status.pid === info.pid;
  return ipcAnswers(info.socket);
}
async function waitForStart(timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const info = readInfo();
    if (await live(info)) return info;
    await sleep(100);
  }
  throw new Error('daemon did not become ready; see daemon.log');
}
function staleNote(info) {
  return info?.pid && pidAlive(info.pid)
    ? ` (daemon.json names pid ${info.pid}, which is alive but is not a Browser Controller daemon — left untouched)`
    : '';
}
async function start() {
  if (!fs.existsSync(entry)) throw new Error(buildMissingMessage);
  const existing = readInfo();
  if (await live(existing)) {
    console.log(`daemon already running (pid ${existing.pid}) on ${existing.host}:${existing.port}`);
    return;
  }
  // The build's own helper (same BC_STATE_DIR) rotates a daemon.log past its size cap.
  const { openDaemonLog } = await import(pathToFileURL(path.join(root, 'mcp-server', 'dist', 'daemon-config.js')).href);
  const log = openDaemonLog();
  const child = spawn(process.execPath, [entry], { detached: true, stdio: ['ignore', log, log], env: process.env });
  child.unref();
  const info = await waitForStart();
  console.log(`daemon started (pid ${info.pid})`);
  console.log(`MCP stdio entry: ${path.join(root, 'mcp-server', 'dist', 'index.js')}`);
  console.log(`daemon endpoints: http/ws://${info.host}:${info.port} (authenticated WS + /pair /status /kill); IPC ${info.socket}`);
}
async function stop() {
  // Without the build the identity proof cannot run; cleaning up "stale" files here could hit a live daemon.
  if (!fs.existsSync(bridgeAuthModule)) throw new Error(buildMissingMessage);
  const info = readInfo();
  if (!(await live(info))) {
    try { fs.unlinkSync(infoFile); } catch {}
    // One judgement for the lock, shared with the daemon (same BC_STATE_DIR): only a stale file goes.
    if (!fs.existsSync(daemonConfigModule)) throw new Error(buildMissingMessage);
    const { reclaimStaleDaemonLock } = await import(pathToFileURL(daemonConfigModule).href);
    if (await reclaimStaleDaemonLock() === 'held') console.log('lock held by a live or starting daemon (a daemon may be starting); left untouched');
    console.log(`daemon is not running${staleNote(info)}`);
    return;
  }
  // Identity verified above: only now is it safe to signal this pid.
  process.kill(info.pid, 'SIGTERM');
  const end = Date.now() + 5000;
  while (Date.now() < end && pidAlive(info.pid)) await sleep(100);
  if (pidAlive(info.pid)) throw new Error(`daemon pid ${info.pid} did not stop`);
  console.log('daemon stopped');
}
async function main() {
  const command = process.argv[2] || 'status';
  if (command === 'start') await start();
  else if (command === 'stop') await stop();
  else if (command === 'restart') { await stop(); await start(); }
  else if (command === 'health') {
    const info = readInfo();
    const status = fs.existsSync(bridgeAuthModule) && pidAlive(info?.pid) ? await daemonStatus(info) : null;
    const verified = status && typeof status.pid === 'number' && status.pid === info.pid;
    const connected = verified && status.extension?.connected === true;
    const result = {
      healthy: Boolean(connected),
      daemon: verified ? 'up' : 'unverified',
      extension: verified ? (connected ? 'connected' : 'disconnected') : 'unknown',
      ...(verified ? { agents: Array.isArray(status.agents) ? status.agents.length : null, uptimeMs: status.uptimeMs ?? null } : {}),
    };
    console.log(JSON.stringify(result));
    if (!connected) process.exitCode = 1;
  }
  else if (command === 'status') {
    if (!fs.existsSync(bridgeAuthModule)) {
      console.log(`${buildMissingMessage} (the daemon's identity cannot be checked without it)`);
      process.exitCode = 1;
      return;
    }
    const info = readInfo();
    if (!(await live(info))) { console.log(`daemon is not running${staleNote(info)}`); process.exitCode = 1; }
    else console.log(JSON.stringify({ ...info, running: true }, null, 2));
  } else throw new Error(`unknown command: ${command}`);
}
// Only the CLI runs the command; tests import the helpers.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) await main();
