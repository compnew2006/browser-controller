import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('drive.mjs large response', () => {
  it('delivers a result larger than 65536 bytes complete through a pipe', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-drive-'));
    const state = path.join(home, '.browser-controller');
    fs.mkdirSync(state);
    fs.writeFileSync(path.join(state, 'token.json'), JSON.stringify({ token: 'test-token' }));
    const payload = 'x'.repeat(200_000);
    const server = net.createServer((sock) => {
      let buf = '';
      sock.setEncoding('utf8');
      sock.on('data', (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.kind === 'hello') sock.write(JSON.stringify({ kind: 'welcome' }) + '\n');
          else if (msg.kind === 'call') sock.write(JSON.stringify({ kind: 'result', id: msg.id, success: true, result: { data: payload } }) + '\n');
        }
      });
    });
    await new Promise<void>((r) => server.listen(path.join(state, 'daemon.sock'), r));
    try {
      const child = spawn(process.execPath, ['scripts/drive.mjs', 'browser_screenshot', '{}'], {
        cwd: process.cwd(), env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      // Delay reading so the pipe buffer fills, as with a slow external consumer.
      await new Promise((r) => setTimeout(r, 700));
      let out = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (c) => { out += c; });
      const code = await new Promise<number | null>((r) => child.on('close', r));
      expect(code).toBe(0);
      const parsed = JSON.parse(out);
      expect(parsed.result.data).toBe(payload);
    } finally {
      server.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 20_000);
});
