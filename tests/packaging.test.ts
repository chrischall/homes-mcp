// Publish-time invariants (package.json / plugin.json / .mcp.json /
// server.json / the mcpb manifest schema) and the manifest/README tool roster,
// from the mcp-utils /test kit. plugin.json must declare its MCP config under
// `mcpServers` — an `mcp` key is silently ignored by Claude Code.
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { checkManifestRoster, checkPackaging } from '@chrischall/mcp-utils/test';
import { servedTools } from './_tools.js';

const ROOT = join(import.meta.dirname, '..');

describe('packaging', () => {
  it('passes the fleet packaging checks', () => {
    expect(checkPackaging({ root: ROOT })).toEqual([]);
  });

  it('manifest.json and the README name exactly the served tools', async () => {
    expect(
      checkManifestRoster({ root: ROOT, registered: await servedTools(), readme: true, prefix: 'homes' }),
    ).toEqual([]);
  });
});
