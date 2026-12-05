// Context-group hints (`_meta.mint`, the mcp-host context-groups contract),
// read off tools/list (see tests/_tools.ts). The contract rules come from the
// mcp-utils /test kit; the intent table below is this server's decision.
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { expectMintHintContract, listRegisteredTools, mintHintReport } from '@chrischall/mcp-utils/test';
import { homeMeta, withHint } from '../src/tools/hints.js';
import { servedTools } from './_tools.js';

/**
 * The intent every tool declares — this table is the assertion, so a new tool
 * cannot skip the decision. homes.com serves listings, history and the
 * signed-in user's saved homes/searches, none of which carries a date or
 * change feed that answers a "what's new / due / on" ask, so every read is a
 * lookup and nothing is canonical. The local calculators and the label-only
 * session trio are `other`.
 */
const EXPECTED_BY_INTENT: Record<string, string[]> = {
  lookup: [
    'homes_search_properties',
    'homes_get_property',
    'homes_get_property_photos',
    'homes_compare_properties',
    'homes_get_property_history',
    'homes_get_tax_history',
    'homes_get_history',
    'homes_get_nearby_listings',
    'homes_get_market_report',
    'homes_get_saved_homes',
    'homes_get_saved_searches',
    'homes_get_by_address',
    'homes_resolve_addresses',
    'homes_bulk_get',
  ],
  other: [
    'homes_calculate_mortgage',
    'homes_calculate_affordability',
    'homes_estimate_rent_vs_buy',
    'homes_get_session_context',
    'homes_register_session',
    'homes_set_active_session',
  ],
};

const sorted = (r: Record<string, string[]>) =>
  Object.fromEntries(Object.entries(r).map(([k, v]) => [k, [...v].sort()]));

describe('_meta.mint on tools/list', () => {
  it('meets the host contract, all in the home domain', async () => {
    expectMintHintContract(await servedTools(), { prefix: 'homes', domain: 'home' });
  });

  it('declares the intent table, with no canonical read and no subject', async () => {
    const tools = await servedTools();
    const report = mintHintReport(tools, { prefix: 'homes' });
    expect(sorted(report.byIntent)).toEqual(sorted(EXPECTED_BY_INTENT));
    expect(report.canonical).toEqual([]);
    expect(
      tools.filter((t) => t._meta?.mint && 'subject' in (t._meta.mint as object)).map((t) => t.name),
    ).toEqual([]);
  });

  it('the healthcheck joins no group', async () => {
    const hc = (await servedTools()).find((t) => t.name === 'homes_healthcheck');
    expect(hc?._meta?.mint).toBeUndefined();
  });

  it('carries the words a person says for the everyday asks', async () => {
    const tools = await servedTools();
    const aliases = (name: string) =>
      (tools.find((t) => t.name === name)?._meta?.mint as { aliases?: string[] } | undefined)?.aliases ?? [];
    expect(aliases('homes_search_properties')).toContain('homes for sale');
    expect(aliases('homes_get_saved_homes')).toContain('saved homes');
    expect(aliases('homes_calculate_mortgage')).toContain('mortgage payment');
  });
});

describe('withHint', () => {
  it('merges the hint into the _meta of the tool a realty-core registrar registers, keeping its other _meta', async () => {
    const [tool] = await listRegisteredTools((server) => {
      withHint(server, homeMeta('lookup')).registerTool(
        'named',
        { description: 'x', inputSchema: z.object({}), _meta: { other: 1 } } as never,
        async () => ({ content: [] }),
      );
    });
    expect(tool?._meta).toEqual({ other: 1, mint: { domain: 'home', intent: 'lookup' } });
  });
});
