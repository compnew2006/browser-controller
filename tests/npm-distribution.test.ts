import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleSetupCli, setupGuide } from '../mcp-server/src/setup-cli.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (rel: string) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

/**
 * npm + MCP Registry distribution contract. The unscoped npm name belongs to
 * someone else, so the package ships scoped; the registry identity must name
 * the same GitHub owner as the repository, and the tarball must carry
 * everything `setup` points at (extension, agent rules, pairing script).
 */
describe('npm distribution packaging', () => {
  const pkg = readJson('package.json');
  const server = readJson('server.json');

  it('publishes under the scoped name with public access', () => {
    expect(pkg.name).toBe('@compnew2006/browser-controller');
    expect(pkg.publishConfig).toEqual({ access: 'public' });
    expect(pkg.bin['browser-controller']).toBe('mcp-server/dist/index.js');
  });

  it('registry identity matches the repository owner and the npm package', () => {
    expect(pkg.mcpName).toBe('io.github.compnew2006/browser-controller');
    expect(server.name).toBe(pkg.mcpName);
    expect(server.description.length).toBeLessThanOrEqual(100);
    const npmPackage = server.packages.find((item: { registryType: string }) => item.registryType === 'npm');
    expect(npmPackage.identifier).toBe(pkg.name);
    expect(npmPackage.version).toBe(pkg.version);
    expect(server.version).toBe(pkg.version);
    expect(npmPackage.transport).toEqual({ type: 'stdio' });
  });

  it('tarball ships a fresh build plus everything setup references', () => {
    expect(pkg.scripts.prepack).toBe('npm run build');
    // git installs (npx github:...) run prepare, not prepack: dist must build there
    expect(pkg.scripts.prepare).toBe('npm run build');
    expect(pkg.files).toContain('mcp-server/dist/**/*.js');
    expect(pkg.files).toContain('extension/');
    expect(pkg.files).toContain('agent-config/');
    expect(pkg.files).toContain('scripts/pairing.mjs');
  });

  it('`setup` prints the extension path and the npx MCP config, then exits', () => {
    const result = spawnSync(process.execPath, [path.join(ROOT, 'mcp-server/dist/index.js'), 'setup'], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(path.join(ROOT, 'extension'));
    expect(result.stdout).toContain('"args": ["-y", "github:compnew2006/browser-controller"]');
    expect(result.stdout).toContain('setup --pairing');
  });

  it('normal MCP launches are not intercepted by the setup CLI', () => {
    expect(handleSetupCli(['node', 'index.js'], ROOT, pkg.version)).toBeNull();
    expect(handleSetupCli(['node', 'index.js', '--agent', 'Cursor'], ROOT, pkg.version)).toBeNull();
    expect(setupGuide(ROOT, pkg.version)).toContain(path.join(ROOT, 'extension'));
  });

  it('unknown setup options fail instead of starting the MCP server', () => {
    const result = spawnSync(process.execPath, [path.join(ROOT, 'mcp-server/dist/index.js'), 'setup', 'bogus'], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Unknown setup option: bogus');
  });
});
