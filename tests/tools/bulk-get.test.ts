import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import {
  FetchproxyBridgeDownError,
  FetchproxyTimeoutError,
} from '@fetchproxy/server';
import type { HomesClient } from '../../src/client.js';
import { registerBulkGetTools } from '../../src/tools/bulk-get.js';
import { createTestHarness, parseToolResult } from '@chrischall/mcp-utils/test';

const mockFetchHtml = vi.fn();
const mockClient = { fetchHtml: mockFetchHtml } as unknown as HomesClient;

let h: Awaited<ReturnType<typeof createTestHarness>>;
beforeAll(async () => {
  h = await createTestHarness((server) => registerBulkGetTools(server, mockClient));
});
beforeEach(() => vi.clearAllMocks());
afterAll(async () => h?.close());

const htmlWith = (listing: unknown) => {
  const doc = {
    '@context': 'https://schema.org',
    '@graph': [{ '@type': 'BreadcrumbList' }, listing],
  };
  return `<html><script type="application/ld+json">${JSON.stringify(doc)}</script></html>`;
};

describe('homes_bulk_get', () => {
  it('fetches N listings concurrently and returns structured results', async () => {
    let n = 0;
    mockFetchHtml.mockImplementation(async () => {
      n++;
      return htmlWith({
        '@type': ['RealEstateListing', 'Product'],
        url: `https://www.homes.com/property/foo/id-${n}/`,
        offers: { price: n * 100_000 },
        mainEntity: { address: { streetAddress: `${n} Main St` } },
      });
    });
    const r = await h.callTool('homes_bulk_get', {
      urls: ['/property/foo/a/', '/property/foo/b/', '/property/foo/c/'],
    });
    expect(r.isError).toBeFalsy();
    const parsed = parseToolResult<{
      count: number;
      results: Array<{
        url?: string;
        property?: { price?: number };
        error?: string;
      }>;
    }>(r);
    expect(parsed.count).toBe(3);
    expect(parsed.results).toHaveLength(3);
    expect(parsed.results.map((row) => row.property?.price).sort()).toEqual([
      100_000, 200_000, 300_000,
    ]);
  });

  it('captures per-row errors without failing the whole call', async () => {
    let n = 0;
    mockFetchHtml.mockImplementation(async () => {
      n++;
      if (n === 2) throw new Error('boom');
      return htmlWith({
        '@type': ['RealEstateListing', 'Product'],
        url: `https://www.homes.com/property/foo/id-${n}/`,
        offers: { price: 500_000 },
        mainEntity: { address: { streetAddress: `${n} Main St` } },
      });
    });
    const r = await h.callTool('homes_bulk_get', {
      urls: ['/property/foo/a/', '/property/foo/b/', '/property/foo/c/'],
    });
    const parsed = parseToolResult<{
      results: Array<{ error?: string; property?: { price?: number } }>;
    }>(r);
    expect(parsed.results[1].error).toMatch(/boom/);
    expect(parsed.results[0].property?.price).toBe(500_000);
    expect(parsed.results[2].property?.price).toBe(500_000);
  });

  it('emits the cohort row envelope: status/error_kind/retryable rows + ok/errored counts (fleet-audit#1091)', async () => {
    mockFetchHtml.mockImplementation(async (path: string) => {
      if (path === '/property/x/b/') {
        throw new FetchproxyTimeoutError({ url: 'https://homes.com/', timeoutMs: 12000 });
      }
      if (path === '/property/x/c/') throw new Error('no listing');
      return htmlWith({
        '@type': ['RealEstateListing', 'Product'],
        url: 'https://www.homes.com/property/x/abc/',
        offers: { price: 1 },
        mainEntity: { address: { streetAddress: '1 Main' } },
      });
    });
    const parsed = parseToolResult<{
      count: number;
      ok: number;
      errored: number;
      results: Array<{
        url: string;
        status: string;
        error_kind?: string;
        retryable?: boolean;
        property?: unknown;
      }>;
    }>(
      await h.callTool('homes_bulk_get', {
        urls: ['/property/x/a/', '/property/x/b/', '/property/x/c/'],
      })
    );
    expect(parsed).toMatchObject({ count: 3, ok: 1, errored: 2 });
    expect(parsed.results[0]).toMatchObject({ url: '/property/x/a/', status: 'ok' });
    expect(parsed.results[1]).toMatchObject({
      url: '/property/x/b/',
      status: 'timeout',
      error_kind: 'timeout',
      retryable: true,
    });
    expect(parsed.results[2]).toMatchObject({
      url: '/property/x/c/',
      error_kind: 'other',
      retryable: false,
    });
  });

  it('preserves input order in the response', async () => {
    let n = 0;
    // Reverse-order delay so first request resolves last — confirms we
    // align responses to input order, not completion order.
    mockFetchHtml.mockImplementation(async (path: string) => {
      n++;
      const id = path.match(/id-([a-z])/)?.[1] ?? 'x';
      return new Promise((resolve) => {
        setTimeout(
          () =>
            resolve(
              htmlWith({
                '@type': ['RealEstateListing', 'Product'],
                url: `https://www.homes.com/property/foo/id-${id}/`,
                offers: { price: 100_000 },
                mainEntity: {
                  address: { streetAddress: `${id.toUpperCase()} Main` },
                },
              })
            ),
          (4 - n) * 5
        );
      });
    });
    const r = await h.callTool('homes_bulk_get', {
      urls: [
        '/property/foo/id-a/',
        '/property/foo/id-b/',
        '/property/foo/id-c/',
      ],
    });
    const parsed = parseToolResult<{
      results: Array<{ property?: { address?: string } }>;
    }>(r);
    expect(parsed.results.map((r) => r.property?.address)).toEqual([
      'A Main',
      'B Main',
      'C Main',
    ]);
  });

  it('caps in-flight fetches at BRIDGE_CONCURRENCY (=6)', async () => {
    // Track the high-water mark of concurrent in-flight fetches. Round-3
    // #78 pinned the cohort-wide cap at 6 — fanning a 20-row batch out
    // unbounded was what tipped the bridge into timeouts.
    let inFlight = 0;
    let peakInFlight = 0;
    mockFetchHtml.mockImplementation(async (path: string) => {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      // Hold the request open briefly so the worker pool actually has
      // a chance to saturate.
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight--;
      const id = path.match(/id-(\d+)/)?.[1] ?? '0';
      return htmlWith({
        '@type': ['RealEstateListing', 'Product'],
        url: `https://www.homes.com/property/foo/id-${id}/`,
        offers: { price: 100_000 },
        mainEntity: { address: { streetAddress: `${id} Main St` } },
      });
    });
    const urls = Array.from({ length: 20 }, (_, i) => `/property/foo/id-${i}/`);
    const r = await h.callTool('homes_bulk_get', { urls });
    const parsed = parseToolResult<{ count: number }>(r);
    expect(parsed.count).toBe(20);
    expect(peakInFlight).toBeLessThanOrEqual(6);
    expect(peakInFlight).toBeGreaterThan(1); // not serialized
  });

  it('surfaces bridge timeouts as a distinct error string (round-3 #78)', async () => {
    // The cohort-wide contract: a bridge timeout must NOT be reported
    // as "no listing found" or as a generic per-row parse error.
    // `classifyRowError` wraps it as 'bridge timeout after retry: …'
    // so a "20/20 with 2 timeouts" summary stays distinguishable from
    // "20/20 with 2 missing listings". Path-keyed so concurrent
    // fan-out order doesn't affect which row gets the timeout.
    const timeoutCounts = new Map<string, number>();
    mockFetchHtml.mockImplementation(async (path: string) => {
      if (path === '/property/x/b/') {
        // Both first attempt + retry throw → row 1 surfaces
        // 'bridge timeout after retry: …'.
        timeoutCounts.set(path, (timeoutCounts.get(path) ?? 0) + 1);
        throw new FetchproxyTimeoutError({
          url: 'https://homes.com/',
          timeoutMs: 12000,
        });
      }
      return htmlWith({
        '@type': ['RealEstateListing', 'Product'],
        url: 'https://www.homes.com/property/x/abc/',
        offers: { price: 100_000 },
        mainEntity: { address: { streetAddress: '1 Main' } },
      });
    });
    const r = await h.callTool('homes_bulk_get', {
      urls: ['/property/x/a/', '/property/x/b/', '/property/x/c/'],
    });
    const parsed = parseToolResult<{
      results: Array<{ error?: string; property?: unknown }>;
    }>(r);
    expect(parsed.results[0].property).toBeTruthy();
    expect(parsed.results[1].error).toMatch(/^bridge timeout after retry:/);
    expect(parsed.results[2].property).toBeTruthy();
    // Confirm the retry path actually fired (first attempt + retry).
    expect(timeoutCounts.get('/property/x/b/')).toBe(2);
  });

  it('retries once on timeout — second attempt success surfaces the row', async () => {
    // Path-keyed: first attempt for `/property/x/a/` times out,
    // second attempt resolves. One retry is consumed; row reports
    // success.
    const attempts = new Map<string, number>();
    mockFetchHtml.mockImplementation(async (path: string) => {
      const n = (attempts.get(path) ?? 0) + 1;
      attempts.set(path, n);
      if (n === 1) {
        throw new FetchproxyTimeoutError({
          url: 'https://homes.com/',
          timeoutMs: 12000,
        });
      }
      return htmlWith({
        '@type': ['RealEstateListing', 'Product'],
        url: 'https://www.homes.com/property/x/abc/',
        offers: { price: 250_000 },
        mainEntity: { address: { streetAddress: '7 Maple Ave' } },
      });
    });
    const r = await h.callTool('homes_bulk_get', {
      urls: ['/property/x/a/'],
    });
    const parsed = parseToolResult<{
      results: Array<{ error?: string; property?: { price?: number } }>;
    }>(r);
    expect(parsed.results[0].error).toBeUndefined();
    expect(parsed.results[0].property?.price).toBe(250_000);
    expect(attempts.get('/property/x/a/')).toBe(2); // one retry consumed
  });

  it('surfaces bridge-down as a distinct error string', async () => {
    mockFetchHtml.mockImplementation(async () => {
      throw new FetchproxyBridgeDownError({
        originalError: 'WebSocket connection refused',
      });
    });
    const r = await h.callTool('homes_bulk_get', {
      urls: ['/property/x/a/'],
    });
    const parsed = parseToolResult<{ results: Array<{ error?: string }> }>(r);
    expect(parsed.results[0].error).toMatch(/^bridge unreachable:/);
  });

  describe('overall hard deadline → partial results, never wedges (#54-parity, D1)', () => {
    const FAST_TUNING = { overallDeadlineMs: 200 };

    it('a single hung row is backfilled as pending; others still resolve', async () => {
      const dh = await createTestHarness((server) =>
        registerBulkGetTools(server, mockClient, FAST_TUNING)
      );
      mockFetchHtml.mockImplementation(async (path: string) => {
        if (path === '/property/x/hang/') {
          // Never settles — the wedging row from the report.
          return new Promise(() => {});
        }
        const id = path.match(/\/([a-z]+)\/$/)?.[1] ?? 'x';
        return htmlWith({
          '@type': ['RealEstateListing', 'Product'],
          url: `https://www.homes.com/property/foo/id-${id}/`,
          offers: { price: 100_000 },
          mainEntity: { address: { streetAddress: `${id} Main St` } },
        });
      });
      const r = await dh.callTool('homes_bulk_get', {
        urls: ['/property/x/a/', '/property/x/hang/', '/property/x/c/'],
      });
      const parsed = parseToolResult<{
        count: number;
        pending?: number;
        results: Array<{
          url?: string;
          status?: string;
          property?: { price?: number };
          error?: string;
        }>;
      }>(r);
      // One row per input, input order preserved.
      expect(parsed.count).toBe(3);
      expect(parsed.results[0].property?.price).toBe(100_000);
      expect(parsed.results[2].property?.price).toBe(100_000);
      // The hung row is surfaced as pending — distinct, machine-readable,
      // and NOT a generic miss / parse error.
      expect(parsed.results[1].property).toBeUndefined();
      expect(parsed.results[1].status).toBe('pending');
      expect(parsed.results[1].error).not.toMatch(/no listing found/i);
      // Partial-result envelope advertises the pending count.
      expect(parsed.pending).toBe(1);
      await dh.close();
    }, 5000);

    it('does not poison the connection: resolves promptly despite a hung row', async () => {
      const dh = await createTestHarness((server) =>
        registerBulkGetTools(server, mockClient, FAST_TUNING)
      );
      mockFetchHtml.mockImplementation(async (path: string) => {
        if (path === '/property/x/hang/') return new Promise(() => {});
        return htmlWith({
          '@type': ['RealEstateListing', 'Product'],
          url: 'https://www.homes.com/property/foo/ok/',
          offers: { price: 1 },
          mainEntity: { address: { streetAddress: '1 Main St' } },
        });
      });
      const start = Date.now();
      const r = await dh.callTool('homes_bulk_get', {
        urls: ['/property/x/a/', '/property/x/hang/', '/property/x/c/'],
      });
      const elapsed = Date.now() - start;
      expect(r.isError).toBeFalsy();
      expect(elapsed).toBeLessThan(3000);
      await dh.close();
    }, 5000);

    it('stops dispatching queued URLs once the deadline fires (chrischall/fleet-audit#131)', async () => {
      const dh = await createTestHarness((server) =>
        registerBulkGetTools(server, mockClient, FAST_TUNING)
      );
      // 20 URLs, each fetch takes 150ms, concurrency 6, deadline 200ms:
      // wave 1 (6) runs 0-150ms, wave 2 (6) is dispatched at 150ms and is
      // still in flight when the deadline fires. Nothing after that may be
      // fetched — the caller has already been told those rows are pending.
      mockFetchHtml.mockImplementation(
        (path: string) =>
          new Promise((resolve) =>
            setTimeout(
              () =>
                resolve(
                  htmlWith({
                    '@type': ['RealEstateListing', 'Product'],
                    url: `https://www.homes.com${path}`,
                    offers: { price: 1 },
                    mainEntity: { address: { streetAddress: '1 Main St' } },
                  })
                ),
              150
            )
          )
      );
      const urls = Array.from({ length: 20 }, (_, i) => `/property/x/u${i}/`);
      const r = await dh.callTool('homes_bulk_get', { urls });
      const parsed = parseToolResult<{ pending?: number }>(r);
      expect(parsed.pending).toBeGreaterThan(0);
      // Let any abandoned runners drain.
      await new Promise((res) => setTimeout(res, 700));
      expect(mockFetchHtml.mock.calls.length).toBeLessThanOrEqual(12);
      await dh.close();
    }, 5000);

    it('all rows resolving before the deadline → no pending marker', async () => {
      const dh = await createTestHarness((server) =>
        registerBulkGetTools(server, mockClient, FAST_TUNING)
      );
      mockFetchHtml.mockImplementation(async () =>
        htmlWith({
          '@type': ['RealEstateListing', 'Product'],
          url: 'https://www.homes.com/property/foo/ok/',
          offers: { price: 1 },
          mainEntity: { address: { streetAddress: '1 Main St' } },
        })
      );
      const r = await dh.callTool('homes_bulk_get', {
        urls: ['/property/x/a/', '/property/x/b/'],
      });
      const parsed = parseToolResult<{
        pending?: number;
        results: Array<{ status?: string; error?: string }>;
      }>(r);
      expect(parsed.pending ?? 0).toBe(0);
      expect(parsed.results.every((row) => row.error === undefined)).toBe(true);
      await dh.close();
    });
  });

  it('omits description by default and accepts include_description', async () => {
    mockFetchHtml.mockResolvedValue(
      htmlWith({
        '@type': ['RealEstateListing', 'Product'],
        url: 'https://www.homes.com/property/x/abc/',
        description: 'Charming bungalow.',
        offers: { price: 100_000 },
        mainEntity: { address: { streetAddress: '1 Main' } },
      })
    );
    const noDesc = parseToolResult<{
      results: Array<{ property?: { description?: string } }>;
    }>(
      await h.callTool('homes_bulk_get', {
        urls: ['/property/x/abc/'],
      })
    );
    expect(noDesc.results[0].property?.description).toBeUndefined();

    const withDesc = parseToolResult<{
      results: Array<{ property?: { description?: string } }>;
    }>(
      await h.callTool('homes_bulk_get', {
        urls: ['/property/x/abc/'],
        include_description: true,
      })
    );
    expect(withDesc.results[0].property?.description).toContain('Charming');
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
      await h.callTool('homes_bulk_get', { urls: ['/property/foo/a/', '/property/foo/b/'] })
    );
    expect(def.results).toHaveLength(2);
    for (const row of def.results) {
      expect(row.property?.listing_agent).toEqual({ name: 'Test Agent' });
    }

    const opted = parseToolResult<Parsed>(
      await h.callTool('homes_bulk_get', {
        urls: ['/property/foo/a/', '/property/foo/b/'],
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
