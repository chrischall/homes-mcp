import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { FetchproxyTimeoutError } from '@fetchproxy/server';
import type { HomesClient } from '../../src/client.js';
import { buildSummary, registerCompareTools } from '../../src/tools/compare.js';
import { createTestHarness, parseToolResult } from '@chrischall/mcp-utils/test';

const mockFetchHtml = vi.fn();
const mockClient = { fetchHtml: mockFetchHtml } as unknown as HomesClient;

let harness: Awaited<ReturnType<typeof createTestHarness>>;
beforeEach(() => vi.clearAllMocks());
afterAll(async () => {
  if (harness) await harness.close();
});

const htmlWith = (listing: unknown) => {
  const doc = {
    '@context': 'https://schema.org',
    '@graph': [{ '@type': 'BreadcrumbList' }, listing],
  };
  return `<html><script type="application/ld+json">${JSON.stringify(doc)}</script></html>`;
};

describe('buildSummary', () => {
  it('aligns per-field values across rows + null-fills errors', () => {
    const rows = [
      {
        url: 'u',
        property: {
          property_id: 'a',
          url: 'u',
          address: '1 Main',
          price: 100,
          beds: 2,
        } as never,
      },
      { url: 'b-url', error: 'fetch failed' },
      {
        url: 'u',
        property: {
          property_id: 'c',
          url: 'u',
          address: '3 Main',
          price: 300,
          beds: 4,
        } as never,
      },
    ];
    const summary = buildSummary(rows);
    const price = summary.find((r) => r.field === 'price')!;
    expect(price.values).toEqual([100, null, 300]);
    const beds = summary.find((r) => r.field === 'beds')!;
    expect(beds.values).toEqual([2, null, 4]);
  });
});

describe('homes_compare_properties tool', () => {
  it('setup', async () => {
    harness = await createTestHarness((server) =>
      registerCompareTools(server, mockClient)
    );
  });

  it('runs concurrent fetches per target and aligns the summary', async () => {
    let n = 0;
    mockFetchHtml.mockImplementation(async () => {
      n++;
      return htmlWith({
        '@type': ['RealEstateListing', 'Product'],
        '@id': `https://www.homes.com/property/foo/id-${n}/`,
        url: `https://www.homes.com/property/foo/id-${n}/`,
        offers: { price: n * 100_000 },
        mainEntity: {
          address: { streetAddress: `${n} Main` },
          numberOfBedrooms: n,
          numberOfBathroomsTotal: n,
        },
      });
    });

    const r = await harness.callTool('homes_compare_properties', {
      targets: [
        { url: '/property/foo/a/' },
        { url: '/property/foo/b/' },
        { url: '/property/foo/c/' },
      ],
    });
    expect(r.isError).toBeFalsy();
    const parsed = parseToolResult<{
      count: number;
      results: Array<{ property?: { price?: number } }>;
    }>(r);
    expect(parsed.count).toBe(3);
    expect(parsed.results.map((res) => res.property?.price)).toEqual([
      100_000, 200_000, 300_000,
    ]);
  });

  it('omits summary by default (#18 — opt-in)', async () => {
    let n = 0;
    mockFetchHtml.mockImplementation(async () => {
      n++;
      return htmlWith({
        '@type': ['RealEstateListing', 'Product'],
        url: `https://www.homes.com/property/foo/id-${n}/`,
        offers: { price: n * 100_000 },
        mainEntity: { address: { streetAddress: `${n} Main` } },
      });
    });

    const r = await harness.callTool('homes_compare_properties', {
      targets: [{ url: '/property/foo/a/' }, { url: '/property/foo/b/' }],
    });
    const parsed = parseToolResult<{ summary?: unknown; results: unknown[] }>(r);
    expect(parsed.summary).toBeUndefined();
    expect(parsed.results).toHaveLength(2);
  });

  it('emits summary when include_summary: true', async () => {
    let n = 0;
    mockFetchHtml.mockImplementation(async () => {
      n++;
      return htmlWith({
        '@type': ['RealEstateListing', 'Product'],
        url: `https://www.homes.com/property/foo/id-${n}/`,
        offers: { price: n * 100_000 },
        mainEntity: { address: { streetAddress: `${n} Main` } },
      });
    });

    const r = await harness.callTool('homes_compare_properties', {
      targets: [{ url: '/property/foo/a/' }, { url: '/property/foo/b/' }],
      include_summary: true,
    });
    const parsed = parseToolResult<{
      summary: Array<{ field: string; values: unknown[] }>;
    }>(r);
    expect(parsed.summary).toBeDefined();
    const price = parsed.summary.find((r) => r.field === 'price')!;
    expect(price.values).toEqual([100_000, 200_000]);
  });

  it('summary hoa_fee values mirror the per-row property.hoa_fee shape (#18)', async () => {
    // The two cells for `hoa_fee` in the summary should equal the
    // per-row `property.hoa_fee` — same type, same null-vs-number
    // representation. The fixture has no HOA section so both rows
    // null out.
    let n = 0;
    mockFetchHtml.mockImplementation(async () => {
      n++;
      return htmlWith({
        '@type': ['RealEstateListing', 'Product'],
        url: `https://www.homes.com/property/foo/id-${n}/`,
        offers: { price: 100_000 },
        mainEntity: { address: { streetAddress: `${n} Main` } },
      });
    });
    const r = await harness.callTool('homes_compare_properties', {
      targets: [{ url: '/property/foo/a/' }, { url: '/property/foo/b/' }],
      include_summary: true,
    });
    const parsed = parseToolResult<{
      summary: Array<{ field: string; values: unknown[] }>;
      results: Array<{ property: Record<string, unknown> }>;
    }>(r);
    const hoaSummary = parsed.summary.find((s) => s.field === 'hoa_fee')!;
    expect(hoaSummary.values).toEqual(
      parsed.results.map((row) => row.property.hoa_fee ?? null)
    );
  });

  it('captures per-target errors without failing the whole call', async () => {
    let n = 0;
    mockFetchHtml.mockImplementation(async () => {
      n++;
      if (n === 2) throw new Error('boom');
      return htmlWith({
        '@type': ['RealEstateListing', 'Product'],
        '@id': `https://www.homes.com/property/foo/id-${n}/`,
        url: `https://www.homes.com/property/foo/id-${n}/`,
        offers: { price: 500_000 },
        mainEntity: { address: { streetAddress: `${n} Main` } },
      });
    });

    const r = await harness.callTool('homes_compare_properties', {
      targets: [
        { url: '/property/foo/a/' },
        { url: '/property/foo/b/' },
        { url: '/property/foo/c/' },
      ],
    });
    const parsed = parseToolResult<{
      results: Array<{ error?: string; property?: { price?: number } }>;
    }>(r);
    expect(parsed.results[0].property?.price).toBe(500_000);
    expect(parsed.results[1].error).toMatch(/boom/);
    expect(parsed.results[2].property?.price).toBe(500_000);
  });

  it('surfaces bridge timeouts as a distinct error string (round-3 #78)', async () => {
    // Compare caps inputs at 8 so the BRIDGE_CONCURRENCY (=6) bound
    // rarely binds, but the distinct-timeout wrapper still matters —
    // a bridge timeout on row 2 of an 8-row compare must not look
    // like a parse error or "no listing". Path-keyed so concurrent
    // fan-out order doesn't affect which row gets the timeout.
    let i = 0;
    mockFetchHtml.mockImplementation(async (path: string) => {
      if (path === '/property/foo/b/') {
        // Both first attempt + retry throw → row 1 surfaces
        // 'bridge timeout after retry: …'.
        throw new FetchproxyTimeoutError({
          url: 'https://homes.com/',
          timeoutMs: 12000,
        });
      }
      i++;
      return htmlWith({
        '@type': ['RealEstateListing', 'Product'],
        '@id': `https://www.homes.com/property/foo/id-${i}/`,
        url: `https://www.homes.com/property/foo/id-${i}/`,
        offers: { price: 500_000 },
        mainEntity: { address: { streetAddress: `${i} Main` } },
      });
    });
    const r = await harness.callTool('homes_compare_properties', {
      targets: [
        { url: '/property/foo/a/' },
        { url: '/property/foo/b/' },
        { url: '/property/foo/c/' },
      ],
    });
    const parsed = parseToolResult<{
      results: Array<{ error?: string; property?: unknown }>;
    }>(r);
    expect(parsed.results[0].property).toBeTruthy();
    expect(parsed.results[1].error).toMatch(/^bridge timeout after retry:/);
    expect(parsed.results[2].property).toBeTruthy();
    // Cohort row envelope (fleet-audit#1091): the failed row is classified
    // + flagged retryable, and the envelope counts ok vs errored rows.
    const env = parseToolResult<{
      ok: number;
      errored: number;
      results: Array<{ url?: string; status?: string; error_kind?: string; retryable?: boolean }>;
    }>(r);
    expect(env).toMatchObject({ ok: 2, errored: 1 });
    expect(env.results[1]).toMatchObject({
      url: '/property/foo/b/',
      status: 'timeout',
      error_kind: 'timeout',
      retryable: true,
    });
    expect(env.results[0].status).toBe('ok');
  });

  it('omits listing-agent telephone/email unless include_agent_contact (fleet-audit#1022)', async () => {
    let n = 0;
    mockFetchHtml.mockImplementation(async () => {
      n++;
      return htmlWith({
        '@type': ['RealEstateListing', 'Product'],
        url: `https://www.homes.com/property/foo/id-${n}/`,
        offers: {
          price: 100_000,
          offeredBy: [
            {
              name: 'Test Agent',
              telephone: '+1-555-555-0199',
              email: 'agent@example.com',
            },
          ],
        },
        mainEntity: {},
      });
    });
    type Parsed = {
      results: Array<{ property?: { listing_agent?: Record<string, string> } }>;
    };
    const def = parseToolResult<Parsed>(
      await harness.callTool('homes_compare_properties', { targets: [{ url: '/property/foo/a/' }, { url: '/property/foo/b/' }] })
    );
    expect(def.results).toHaveLength(2);
    for (const row of def.results) {
      expect(row.property?.listing_agent).toEqual({ name: 'Test Agent' });
    }

    const opted = parseToolResult<Parsed>(
      await harness.callTool('homes_compare_properties', {
        targets: [{ url: '/property/foo/a/' }, { url: '/property/foo/b/' }],
        include_agent_contact: true,
      })
    );
    for (const row of opted.results) {
      expect(row.property?.listing_agent).toEqual({
        name: 'Test Agent',
        telephone: '+1-555-555-0199',
        email: 'agent@example.com',
      });
    }
  });
});

describe('homes_compare_properties description', () => {
  it('documents the row envelope: status/error_kind/retryable, ok/errored, deadline pending rows', async () => {
    const th = await createTestHarness((server) => registerCompareTools(server, mockClient));
    try {
      const tool = (await th.listTools()).find((t) => t.name === 'homes_compare_properties');
      expect(tool?.description).toMatch(/error_kind/);
      expect(tool?.description).toMatch(/retryable/);
      expect(tool?.description).toMatch(/`ok` \/ `errored`/);
      expect(tool?.description).toMatch(/pending/);
    } finally {
      await th.close();
    }
  });
});
