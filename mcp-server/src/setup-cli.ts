/**
 * Human-facing setup, kept apart from the MCP stdio path: only an exact
 * `setup` first argument (or the legacy `--setup <target>`) lands here, so a
 * client launching the bin with no arguments — or with `--agent <name>` —
 * still gets the MCP server on stdio, untouched.
 *
 *   browser-controller setup              print extension path + pairing steps
 *   browser-controller setup --pairing    register the native pairing host
 *   browser-controller setup cursor|claude|all
 *                                         install agent rules (agent-config)
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

/** The setup guide printed by `browser-controller setup`. */
export function setupGuide(packageRoot: string, version: string): string {
  const extensionDir = join(packageRoot, 'extension');
  return [
    `Browser Controller ${version} — setup`,
    '',
    '1. Load the Chrome extension (one time):',
    '   Open chrome://extensions, turn on Developer mode, click "Load unpacked",',
    '   and select this folder:',
    `     ${extensionDir}`,
    '   Tip: install globally (npm install -g github:compnew2006/browser-controller) so',
    '   this folder stays put; an npx cache folder can be cleaned away.',
    '',
    '2. Pair the extension with the local daemon (one time), from the same',
    '   install you loaded the extension from:',
    '     browser-controller setup --pairing',
    '   That registers the native pairing host so the extension enrolls itself.',
    '   (Pairing pins this install folder; re-run it if you move/reinstall.)',
    '   Manual alternative: paste the enrollment secret from',
    '   ~/.browser-controller/enrollment.json into the extension popup Settings.',
    '',
    '3. Add the MCP server to your client config:',
    '   {',
    '     "mcpServers": {',
    '       "browser-controller": {',
    '         "command": "npx",',
    '         "args": ["-y", "github:compnew2006/browser-controller"]',
    '       }',
    '     }',
    '   }',
    '   Local checkout instead: "command": "node",',
    '   "args": ["/path/to/browser-controller/mcp-server/dist/index.js"].',
    '',
    '4. Optional agent rules:',
    '     npx -y github:compnew2006/browser-controller setup cursor   (or claude / all)',
    '',
    'Running with no arguments starts the MCP server on stdio.',
  ].join('\n');
}

/** Run a script bundled in the package; returns its exit status. */
function runBundledScript(packageRoot: string, relPath: string, args: string[]): number {
  const result = spawnSync(process.execPath, [join(packageRoot, relPath), ...args], { stdio: 'inherit' });
  return result.status ?? 1;
}

/**
 * Handle a setup/help invocation. Returns the exit code when argv asked for
 * one, or null when this is a normal MCP stdio launch.
 */
export function handleSetupCli(argv: string[], packageRoot: string, version: string): number | null {
  const legacySetupIdx = argv.indexOf('--setup');
  if (legacySetupIdx !== -1) {
    return runBundledScript(packageRoot, join('agent-config', 'setup.mjs'), [argv[legacySetupIdx + 1] || '']);
  }
  if (argv[2] === 'setup') {
    const sub = argv[3];
    if (sub === '--pairing' || sub === 'pairing') {
      return runBundledScript(packageRoot, join('scripts', 'pairing.mjs'), ['install', ...argv.slice(4)]);
    }
    if (sub && ['cursor', 'claude', 'all'].includes(sub)) {
      return runBundledScript(packageRoot, join('agent-config', 'setup.mjs'), [sub]);
    }
    if (sub) {
      console.error(`Unknown setup option: ${sub}`);
      console.error('Usage: browser-controller setup [--pairing|cursor|claude|all]');
      return 1;
    }
    console.log(setupGuide(packageRoot, version));
    return 0;
  }
  if (argv[2] === '--help' || argv[2] === '-h') {
    console.log('Usage: browser-controller [--agent <name>]   start the MCP server on stdio');
    console.log('       browser-controller setup [--pairing|cursor|claude|all]');
    return 0;
  }
  return null;
}
