#!/usr/bin/env node
/**
 * Isolated end-to-end user-control takeover check (design 2026-12-14).
 * It owns a temporary daemon state directory, extension copy and Chromium
 * profile; it never pairs with a user's browser, daemon or normal profile.
 * The owner's hand is Playwright's trusted mouse/keyboard on the fixture
 * page (scripts/pages/user-control-fixture.html); the agent is a real MCP
 * client against the built daemon + extension, with the movement shield
 * (agentMouseMovementLock) enabled in the isolated profile.
 *
 * Proves, in order: pill shown while shielded -> interactive and iframe
 * clicks do not take over (and never reach the page) -> empty-area click
 * takes over without reaching the page -> user input works (same-page
 * verification) -> agent snapshot/click refused USER_IN_CONTROL ->
 * browser_wait {until:"user-done"} waits -> Done restores the shield ->
 * the wait resolves -> user input is blocked again -> agent snapshot and
 * navigation succeed.
 *
 * Requires `npm run build` first. Set USER_CONTROL_PLAYWRIGHT_MODULE and
 * USER_CONTROL_CHROME_EXECUTABLE (or the VAULT_* equivalents) when
 * Playwright and Chrome for Testing are supplied by the host rather than
 * this project; otherwise a full Chrome in the Playwright browser cache
 * is used (the headless shell cannot load extensions).
 */
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { authenticatedHttpGet } = await import(pathToFileURL(path.join(ROOT, 'mcp-server', 'dist', 'bridge-auth.js')).href);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const checks = {};
let stage = 'setup';
const ensure = (condition, message) => { if (!condition) throw new Error(message); };
const check = (name, condition, message) => { ensure(condition, message); checks[name] = 'ok'; };

async function playwrightApi() {
  const modulePath = process.env.USER_CONTROL_PLAYWRIGHT_MODULE || process.env.VAULT_PLAYWRIGHT_MODULE;
  const mod = modulePath
    ? await import(pathToFileURL(path.resolve(modulePath)).href)
    : await import('playwright');
  return mod.chromium || mod.default?.chromium;
}

/** Full Chrome only: the headless shell cannot load the extension. */
async function chromeExecutable(chromium) {
  const fromEnv = process.env.USER_CONTROL_CHROME_EXECUTABLE || process.env.VAULT_CHROME_EXECUTABLE;
  if (fromEnv) return fromEnv;
  const bundled = chromium.executablePath();
  if (bundled && existsSync(bundled) && !bundled.includes('headless')) return bundled;
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), '.cache', 'ms-playwright');
  const entries = await fs.readdir(cache).catch(() => []);
  for (const entry of entries.sort().reverse()) {
    for (const rel of ['chrome-linux64/chrome', 'chrome-linux/chrome', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium']) {
      const candidate = path.join(cache, entry, rel);
      if (existsSync(candidate)) return candidate;
    }
  }
  return bundled;
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitForDaemon(port, secret, child) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('isolated daemon exited before readiness');
    try {
      const response = await authenticatedHttpGet(`http://127.0.0.1:${port}`, '/status', secret, {
        signal: AbortSignal.timeout(700),
      });
      if (response.ok) return;
    } catch { /* wait for listener */ }
    await sleep(100);
  }
  throw new Error('isolated daemon did not become ready');
}

async function waitForEnrollment(stateDir, child) {
  const enrollmentPath = path.join(stateDir, 'enrollment.json');
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('isolated daemon exited before enrollment setup');
    try { return JSON.parse(await fs.readFile(enrollmentPath, 'utf8')); }
    catch { await sleep(50); }
  }
  throw new Error('isolated daemon did not create enrollment state');
}

async function startFixture() {
  const html = await fs.readFile(path.join(ROOT, 'scripts', 'pages', 'user-control-fixture.html'), 'utf8');
  const server = http.createServer((request, response) => {
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    if (pathname === '/redirect') {
      response.writeHead(302, { location: '/target', 'cache-control': 'no-store' });
      response.end();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(html);
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return { server, baseUrl, url: `${baseUrl}/` };
}

function resultText(result) {
  return (result?.content || []).filter((item) => item.type === 'text').map((item) => item.text).join('\n');
}

/** Shield frame colour is page-visible: blue agent, green user. */
const frameColour = (page) => page.evaluate(() => {
  const shield = document.getElementById('__bc-lock-shield');
  // CSS serialization writes rgb() with spaces; compare without them.
  return shield ? `${shield.style.background} ${shield.style.boxShadow}`.replaceAll(' ', '') : '';
});
const isUserFrame = async (page) => (await frameColour(page)).includes('22,163,74');
const isAgentFrame = async (page) => {
  const colour = await frameColour(page);
  return colour.includes('37,99,235') && !colour.includes('22,163,74');
};

async function waitForFrame(page, predicate, label) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (await predicate(page)) return;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function clickCentre(page, selector) {
  const box = await page.locator(selector).boundingBox();
  ensure(box, `${selector} has no bounding box`);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

async function main() {
  const chromium = await playwrightApi();
  const executablePath = await chromeExecutable(chromium);
  ensure(executablePath && existsSync(executablePath),
    'set USER_CONTROL_CHROME_EXECUTABLE to an installed Chrome for Testing binary');
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'bc-user-control-'));
  const stateDir = path.join(tempRoot, 'state');
  const profileDir = path.join(tempRoot, 'profile');
  const extensionDir = path.join(tempRoot, 'extension');
  const wsPort = await freePort();
  const fixture = await startFixture();
  let daemon;
  let context;
  let client;
  let transport;

  try {
    stage = 'isolated-daemon';
    await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
    daemon = spawn(process.execPath, [path.join(ROOT, 'mcp-server/dist/daemon.js')], {
      cwd: ROOT,
      env: { ...process.env, BC_STATE_DIR: stateDir, WS_PORT: String(wsPort), BC_RATE_LIMIT_PER_MIN: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    daemon.stdout.on('data', () => {});
    daemon.stderr.on('data', () => {});
    daemon.on('error', () => {});
    const enrollment = await waitForEnrollment(stateDir, daemon);
    ensure(typeof enrollment.secret === 'string' && enrollment.secret.length > 0, 'isolated enrollment setup failed');
    await waitForDaemon(wsPort, enrollment.secret, daemon);

    await fs.cp(path.join(ROOT, 'extension'), extensionDir, { recursive: true });
    const manifestPath = path.join(extensionDir, 'manifest.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    manifest.permissions = manifest.permissions.filter((permission) => permission !== 'nativeMessaging');
    manifest.host_permissions = manifest.host_permissions.map((entry) => entry.replace('127.0.0.1:7225', `127.0.0.1:${wsPort}`));
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));

    const connectionPolicyPath = path.join(extensionDir, 'lib/connection-policy.js');
    let connectionPolicySource = await fs.readFile(connectionPolicyPath, 'utf8');
    connectionPolicySource = connectionPolicySource.replace('export const DEFAULT_WS_PORT = 7225;', `export const DEFAULT_WS_PORT = ${wsPort};`);
    ensure(connectionPolicySource.includes(`export const DEFAULT_WS_PORT = ${wsPort};`), 'isolated extension port configuration failed');
    await fs.writeFile(connectionPolicyPath, connectionPolicySource);

    const connectionPath = path.join(extensionDir, 'lib/connection.js');
    let connectionSource = await fs.readFile(connectionPath, 'utf8');
    connectionSource = connectionSource.replace("let enrollmentSecret = '';", `let enrollmentSecret = ${JSON.stringify(enrollment.secret)};`);
    connectionSource = connectionSource.replace("const NATIVE_PAIRING_HOST = 'com.browser_controller.pairing';", "const NATIVE_PAIRING_HOST = 'com.browser_controller.fixture-disabled';");
    ensure(connectionSource.includes(JSON.stringify(enrollment.secret))
      && connectionSource.includes('com.browser_controller.fixture-disabled'), 'isolated extension pairing configuration failed');
    await fs.writeFile(connectionPath, connectionSource);

    stage = 'disposable-browser';
    context = await chromium.launchPersistentContext(profileDir, {
      executablePath,
      headless: true,
      viewport: { width: 1280, height: 800 },
      args: [
        '--no-first-run', '--disable-default-apps',
        `--disable-extensions-except=${extensionDir}`,
        `--load-extension=${extensionDir}`,
      ],
    });
    let worker = context.serviceWorkers()[0];
    if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 15_000 });
    const extensionId = new URL(worker.url()).host;
    ensure(/^[a-p]{32}$/.test(extensionId), 'isolated extension did not receive an ID');

    // The feature exists only with the movement/input shield enabled.
    stage = 'enable-shield';
    await worker.evaluate(() => chrome.storage.local.set({ agentMouseMovementLock: true }));
    const shieldOn = await worker.evaluate(async () =>
      (await chrome.storage.local.get('agentMouseMovementLock')).agentMouseMovementLock === true);
    check('movementShieldEnabled', shieldOn, 'agentMouseMovementLock did not stick in the isolated profile');

    transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(ROOT, 'mcp-server/dist/index.js'), '--agent', 'UserControlFixture'],
      env: { ...process.env, BC_STATE_DIR: stateDir, WS_PORT: String(wsPort), BROWSER_CONTROLLER_DAEMON_MODE: 'connect' },
      stderr: 'pipe',
    });
    transport.stderr?.on('data', () => {});
    stage = 'actual-mcp';
    client = new Client({ name: 'user-control-fixture', version: '1.0.0' }, { capabilities: {} });
    await client.connect(transport);
    const call = (name, args) => client.callTool({ name, arguments: args });

    const navigation = await call('browser_navigate', { url: fixture.url, snapshot: false });
    ensure(!navigation?.isError, `browser_navigate failed: ${resultText(navigation).slice(0, 200)}`);
    const tabMatch = /^tabId:\s*(\d+)$/m.exec(resultText(navigation));
    ensure(tabMatch, 'MCP navigation did not return a tab ID');
    const tabId = Number(tabMatch[1]);
    const page = context.pages().find((candidate) => candidate.url().startsWith(fixture.url));
    ensure(page, 'MCP-created fixture tab was not found');
    await page.bringToFront();

    stage = 'pill';
    await page.locator('bc-user-control').waitFor({ state: 'attached', timeout: 8_000 });
    await waitForFrame(page, isAgentFrame, 'the blue agent shield frame');
    check('pillShownWhileShielded', true, 'unreachable');
    await sleep(900); // the pill arms after 600 ms standing still

    stage = 'interactive-click-no-takeover';
    await clickCentre(page, '#control-button');
    await sleep(500);
    check('interactiveClickDidNotTakeOver', !(await isUserFrame(page)),
      'clicking a page control took control');
    check('interactiveClickNeverReachedPage',
      (await page.locator('#control-clicks').textContent()) === '0',
      'the shielded control click reached the page');
    const snapshotAfterControl = await call('browser_snapshot', { tabId });
    check('agentSnapshotAfterInteractiveClick', !snapshotAfterControl?.isError,
      `snapshot after an interactive click failed: ${resultText(snapshotAfterControl).slice(0, 200)}`);
    await sleep(900);

    stage = 'iframe-click-no-takeover';
    await clickCentre(page, '#frame');
    await sleep(500);
    check('iframeClickDidNotTakeOver', !(await isUserFrame(page)),
      'clicking the iframe was misclassified as an empty area');
    const snapshotAfterFrame = await call('browser_snapshot', { tabId });
    check('agentSnapshotAfterIframeClick', !snapshotAfterFrame?.isError,
      `snapshot after an iframe click failed: ${resultText(snapshotAfterFrame).slice(0, 200)}`);
    await sleep(900);

    stage = 'empty-click-takeover';
    await clickCentre(page, '#empty-area');
    await waitForFrame(page, isUserFrame, 'the green user-control frame');
    check('emptyClickTookOver', true, 'unreachable');
    check('takeoverClickNeverReachedPage',
      (await page.locator('#empty-clicks').textContent()) === '0',
      'the takeover click was delivered to the page');

    stage = 'user-input';
    await page.locator('#verification').click();
    await page.keyboard.type('123456');
    await page.locator('#verify').click();
    check('userVerificationInputWorked',
      (await page.locator('#verify-result').textContent()) === 'Verified: 123456',
      'same-page verification did not complete in user control');
    await page.locator('#control-button').click();
    check('userControlClickWorked',
      (await page.locator('#control-clicks').textContent()) === '1',
      'page control did not work in user control');

    stage = 'agent-blocked';
    const blockedSnapshot = await call('browser_snapshot', { tabId });
    check('agentSnapshotBlockedUserInControl',
      blockedSnapshot?.isError === true && resultText(blockedSnapshot).includes('USER_IN_CONTROL'),
      `snapshot in user control was not refused USER_IN_CONTROL: ${resultText(blockedSnapshot).slice(0, 200)}`);
    const blockedClick = await call('browser_click', { tabId, target: '#control-button' });
    check('agentClickBlockedUserInControl',
      blockedClick?.isError === true && resultText(blockedClick).includes('USER_IN_CONTROL'),
      `click in user control was not refused USER_IN_CONTROL: ${resultText(blockedClick).slice(0, 200)}`);
    check('blockedAgentClickNeverReachedPage',
      (await page.locator('#control-clicks').textContent()) === '1',
      'the blocked agent click reached the page');

    stage = 'wait-user-done';
    let waitResolved = false;
    const waitPromise = call('browser_wait', { tabId, until: 'user-done', timeout: 20_000 })
      .then((result) => { waitResolved = true; return result; });
    await sleep(1_000);
    check('waitHeldWhileUserControls', !waitResolved,
      'browser_wait user-done resolved before Done');

    stage = 'done';
    await sleep(700); // Done arms 600 ms after the notch stands still
    const hostBox = await page.locator('bc-user-control').boundingBox();
    ensure(hostBox, 'the user-control notch has no bounding box');
    // Done is the notch's trailing button.
    await page.mouse.click(hostBox.x + hostBox.width - 42, hostBox.y + hostBox.height / 2);
    const waitResult = await Promise.race([
      waitPromise,
      sleep(10_000).then(() => { throw new Error('browser_wait user-done did not resolve after Done'); }),
    ]);
    check('waitResolvedAfterDone', !waitResult?.isError && resultText(waitResult).includes('fresh snapshot'),
      `browser_wait user-done after Done: ${resultText(waitResult).slice(0, 200)}`);
    await waitForFrame(page, isAgentFrame, 'the restored blue agent shield frame');
    check('shieldRestoredAfterDone', true, 'unreachable');
    await page.locator('bc-user-control').waitFor({ state: 'attached', timeout: 8_000 });
    check('pillRestoredAfterDone', true, 'unreachable');
    await sleep(900);

    stage = 'user-input-blocked-again';
    await page.evaluate(() => document.getElementById('verification').focus());
    await page.keyboard.type('9');
    await sleep(300);
    check('userInputBlockedAfterDone',
      (await page.locator('#verification').inputValue()) === '123456',
      'user typing reached the page after Done restored the shield');

    stage = 'agent-resumes';
    const resumedSnapshot = await call('browser_snapshot', { tabId });
    check('agentSnapshotAfterDone',
      !resumedSnapshot?.isError && resultText(resumedSnapshot).includes('Page control'),
      `snapshot after Done failed: ${resultText(resumedSnapshot).slice(0, 200)}`);
    const redirect = await call('browser_navigate', { url: `${fixture.baseUrl}/redirect`, tabId, snapshot: false });
    ensure(!redirect?.isError, `redirect navigation failed: ${resultText(redirect).slice(0, 200)}`);
    // The redirect target may still be settling when the first snapshot
    // tries to install the shield; retry briefly, then judge the result.
    let targetSnapshot;
    for (let attempt = 0; attempt < 10; attempt++) {
      targetSnapshot = await call('browser_snapshot', { tabId });
      if (!targetSnapshot?.isError) break;
      await sleep(500);
    }
    check('agentNavigationAfterDone',
      !targetSnapshot?.isError && resultText(targetSnapshot).includes('Redirect target'),
      `snapshot after redirect navigation: ${resultText(targetSnapshot).slice(0, 200)}`);

    const version = await context.browser().version();
    console.log(JSON.stringify({
      result: 'passed',
      browser: version,
      identity: 'temporary-disposable-chromium-profile',
      checks,
    }));
  } finally {
    await client?.close().catch(() => {});
    await context?.close().catch(() => {});
    await new Promise((resolve) => fixture.server.close(resolve));
    if (daemon && daemon.exitCode === null) {
      daemon.kill('SIGTERM');
      await Promise.race([
        new Promise((resolve) => daemon.once('exit', resolve)),
        sleep(3_000),
      ]);
      if (daemon.exitCode === null) daemon.kill('SIGKILL');
    }
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(JSON.stringify({
    result: 'failed',
    stage,
    checks,
    error: error instanceof Error ? error.message.slice(0, 500) : 'unknown failure',
  }));
  process.exitCode = 1;
});
