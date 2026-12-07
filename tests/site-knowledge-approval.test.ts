import { describe, expect, it, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { isKnownWireTool } from '../mcp-server/src/protocol/wire-tools.js';
import { registerTools } from '../mcp-server/src/register-tools.js';
import { toolMap } from '../mcp-server/src/tools/registry.js';

// The knowledge surface that would carry a draft to an owner approval was
// deleted with the unwired knowledge modules. What remains here is the gate
// itself: no knowledge write is reachable through MCP, the wire allowlist or a
// batch, so an approval cannot be requested for a path that does not exist.
describe('site knowledge approval gate', () => {
  it('keeps knowledge writes unavailable through MCP, the wire allowlist and batches before interface qualification', async () => {
    const name = 'browser_site_knowledge_manage';
    const dispatch = vi.fn(async () => ({ success: true }));
    const server = new McpServer({ name: 'knowledge-gate-test', version: '0.0.0' });
    registerTools(server, { callTool: dispatch });
    const client = new Client({ name: 'knowledge-gate-client', version: '0.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      expect((await client.listTools()).tools.some((tool) => tool.name === name)).toBe(false);
      expect(isKnownWireTool(name)).toBe(false);
      const direct = await client.callTool({ name, arguments: { tabId: 7, operation: 'confirm', ownerConfirmed: true } });
      expect(direct.isError).toBe(true);
      const batch = toolMap.get('browser_batch')!;
      const result = await batch.handler({ callTool: dispatch }, {
        tabId: 7, actions: [{ tool: name, params: { operation: 'confirm', ownerConfirmed: true } }],
      });
      expect(result.isError).toBe(true);
      expect(dispatch).not.toHaveBeenCalled();
    } finally { await client.close(); await server.close(); }
  });
});
