import fs from 'node:fs';
import { ipcAnswers } from './ipc-probe.js';

/**
 * Ownership of the shared daemon state: the IPC socket path and daemon.json.
 *
 * More than one daemon process can try to use that state — every thin client
 * spawns a daemon when it believes none is running. Only the daemon that owns
 * a file may remove or replace it:
 *
 *   - deleting the socket disconnects every thin client (they connect
 *     through it) and the daemon keeps listening on a path nobody can reach;
 *   - deleting daemon.json makes those clients believe no daemon exists, so
 *     each spawns the next competitor.
 *
 * Together they turn one failed start into a spawn loop. A daemon that loses
 * the start race, or one that fails to start at all, must therefore leave a
 * live daemon's files alone.
 */
export interface DaemonOwnership {
  /** This process bound the IPC socket, so it may remove the socket file. */
  socket: boolean;
  /** This process wrote daemon.json, so it may remove it. */
  info: boolean;
  /** dev/ino of the socket file this daemon bound — see releaseOwnedSocket. */
  socketIdentity: FileIdentity | null;
  /** dev/ino of the daemon.json this daemon wrote — see releaseOwnedInfo. */
  infoIdentity: FileIdentity | null;
}

/** Identity of a file on disk (device + inode), the way lock-file.ts uses it. */
export interface FileIdentity {
  dev: number;
  ino: number;
}

/** Metadata the daemon publishes about itself (daemon.json). */
export interface DaemonInfo {
  pid: number;
  socket: string;
  port: number;
  host: string;
  startedAt: number;
  version: string;
}

export function createOwnership(): DaemonOwnership {
  return { socket: false, info: false, socketIdentity: null, infoIdentity: null };
}

/** dev/ino of a path, or null when it does not exist. */
function statIdentity(path: string): FileIdentity | null {
  try {
    const st = fs.lstatSync(path);
    return { dev: st.dev, ino: st.ino };
  } catch {
    return null;
  }
}

/**
 * Record that this daemon now owns the socket file it just bound. The file's
 * identity is kept so the removal can compare it (see releaseOwnedSocket).
 */
export function markSocketOwned(socketPath: string, ownership: DaemonOwnership): void {
  ownership.socket = true;
  ownership.socketIdentity = statIdentity(socketPath);
}

/**
 * Publish the daemon metadata. Write-then-rename, so a concurrent thin client
 * never reads a partially written daemon.json: JSON.parse of a truncated file
 * throws, the client's daemonLooksAlive() swallows it, returns false, and it
 * spawns a COMPETING daemon — the exact kill-loop this file tries to prevent.
 * The temporary name carries the pid: two daemons publishing at once must not
 * share one temporary file.
 */
export function publishDaemonInfo(
  infoPath: string,
  socketPath: string,
  ownership: DaemonOwnership,
  meta: Omit<DaemonInfo, 'pid' | 'socket'>,
): void {
  const info: DaemonInfo = { pid: process.pid, socket: socketPath, ...meta };
  const tmp = `${infoPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(info, null, 2));
  fs.renameSync(tmp, infoPath);
  ownership.info = true;
  ownership.infoIdentity = statIdentity(infoPath);
}

/**
 * Claim the IPC socket path for this daemon.
 *
 * A live daemon answers a probe frame (a valid non-hello first frame gets a
 * `denied` reply), so an answering socket belongs to somebody else and must
 * not be taken over: the caller fails instead. A socket nobody answers is a
 * leftover from a crashed daemon and is safe to replace.
 *
 * The probe is asked twice, with a pause between: one timed-out probe must
 * not be enough to declare a live daemon dead, because a daemon busy for
 * longer than the probe timeout looks exactly like a dead one — and the
 * consequence of that wrong judgement is deleting a live daemon's socket.
 */
export async function claimIpcSocketPath(socketPath: string): Promise<void> {
  if (await socketHasLiveOwner(socketPath)) {
    throw new Error(`IPC socket ${socketPath} is served by a live daemon; refusing to take it over`);
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
  if (await socketHasLiveOwner(socketPath)) {
    throw new Error(`IPC socket ${socketPath} is served by a live daemon; refusing to take it over`);
  }
  if (process.platform === 'win32') return; // a named pipe is not a file
  try {
    fs.unlinkSync(socketPath);
  } catch {
    // Nothing to clean up: the path was free.
  }
}

/** Does a daemon answer on this socket path? */
export function socketHasLiveOwner(socketPath: string): Promise<boolean> {
  return ipcAnswers(socketPath);
}

/**
 * Remove the IPC socket file — only when this daemon bound it.
 *
 * Compare before remove: if the file was replaced after this daemon bound it
 * (same path, different inode), the file now belongs to somebody else and
 * this function leaves it alone. This is the same discipline lock-file.ts
 * applies to daemon.lock. When the identity cannot be established at all,
 * nothing is removed: an unproven file is somebody else's.
 *
 * Note: the daemon removes its own path BEFORE closing the IPC server,
 * because Node deletes the path itself when the server closes — and that
 * removal has no ownership check.
 */
export function releaseOwnedSocket(socketPath: string, ownership: DaemonOwnership): void {
  if (!ownership.socket) return;
  const mine = ownership.socketIdentity;
  const current = statIdentity(socketPath);
  ownership.socket = false;
  ownership.socketIdentity = null;
  if (!mine || !current || mine.dev !== current.dev || mine.ino !== current.ino) {
    return;
  }
  try {
    fs.unlinkSync(socketPath);
  } catch {
    // Already gone.
  }
}

/**
 * Remove daemon.json — only when this daemon wrote it.
 *
 * Compare before remove, like releaseOwnedSocket: a daemon.json that was
 * replaced after this daemon wrote it belongs to somebody else and stays, and
 * an unproven file is not removed at all.
 */
export function releaseOwnedInfo(infoPath: string, ownership: DaemonOwnership): void {
  if (!ownership.info) return;
  const mine = ownership.infoIdentity;
  const current = statIdentity(infoPath);
  ownership.info = false;
  ownership.infoIdentity = null;
  if (!mine || !current || mine.dev !== current.dev || mine.ino !== current.ino) {
    return;
  }
  try {
    fs.unlinkSync(infoPath);
  } catch {
    // Already gone.
  }
}
