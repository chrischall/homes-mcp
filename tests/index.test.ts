// Smoke test for the full tool surface. Verifies every homes_* tool is
// registered and visible over the MCP wire — catches "forgot to wire it
// up in index.ts" mistakes that the per-tool tests miss.
import { describe, it, expect } from 'vitest';
import { servedTools } from './_tools.js';

const EXPECTED_TOOLS = [
  'homes_search_properties',
  'homes_get_property',
  'homes_get_property_photos',
  'homes_compare_properties',
  'homes_calculate_mortgage',
  'homes_calculate_affordability',
  'homes_healthcheck',
  'homes_get_property_history',
  'homes_get_tax_history',
  'homes_get_history',
  'homes_get_nearby_listings',
  'homes_get_market_report',
  'homes_get_saved_homes',
  'homes_get_saved_searches',
  'homes_estimate_rent_vs_buy',
  'homes_get_by_address',
  'homes_get_session_context',
  'homes_register_session',
  'homes_set_active_session',
  'homes_bulk_get',
  'homes_resolve_addresses',
];

describe('tool registration', () => {
  it('registers every advertised homes_* tool', async () => {
    const names = (await servedTools()).map((t) => t.name).sort();
    expect(names).toEqual([...EXPECTED_TOOLS].sort());
  });
});
