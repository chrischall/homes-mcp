// The full served `tools/list` (annotations, schemas, `_meta`), built from the
// same registrar list src/index.ts hands to runMcp — so the shared registrars
// (realty-core calculators, the mcp-utils session trio, the bridge
// healthcheck) are checked exactly as a client sees them.
import { vi } from 'vitest';
import { listRegisteredTools } from '@chrischall/mcp-utils/test';
import { createSessionRegistry } from '@chrischall/mcp-utils/session';
import type { HomesClient } from '../src/client.js';
import { registerSearchTools } from '../src/tools/search.js';
import { registerPropertyTools } from '../src/tools/properties.js';
import { registerMortgageTools } from '../src/tools/mortgage.js';
import { registerCompareTools } from '../src/tools/compare.js';
import { registerAffordabilityTools } from '../src/tools/affordability.js';
import { registerPhotosTools } from '../src/tools/photos.js';
import { registerHealthcheckTools } from '../src/tools/healthcheck.js';
import { registerHistoryTools } from '../src/tools/history.js';
import { registerNearbyTools } from '../src/tools/nearby.js';
import { registerMarketTools } from '../src/tools/market.js';
import { registerSavedTools } from '../src/tools/saved.js';
import { registerRentVsBuyTools } from '../src/tools/rent-vs-buy.js';
import { registerByAddressTools } from '../src/tools/by-address.js';
import { registerSessionsTools } from '../src/tools/sessions.js';
import { registerBulkGetTools } from '../src/tools/bulk-get.js';
import { registerResolveAddressesTools } from '../src/tools/resolve-addresses.js';

export const mockClient = {
  fetchHtml: vi.fn(),
  fetchJson: vi.fn(),
  runProbe: vi.fn(),
  bridgeStatus: vi.fn(),
} as unknown as HomesClient;

export function servedTools() {
  return listRegisteredTools([
    (s) => registerSearchTools(s, mockClient),
    (s) => registerPropertyTools(s, mockClient),
    (s) => registerMortgageTools(s),
    (s) => registerCompareTools(s, mockClient),
    (s) => registerAffordabilityTools(s),
    (s) => registerPhotosTools(s, mockClient),
    (s) => registerHealthcheckTools(s, mockClient),
    (s) => registerHistoryTools(s, mockClient),
    (s) => registerNearbyTools(s, mockClient),
    (s) => registerMarketTools(s, mockClient),
    (s) => registerSavedTools(s, mockClient),
    (s) => registerRentVsBuyTools(s),
    (s) => registerByAddressTools(s, mockClient),
    (s) => registerSessionsTools(s, createSessionRegistry()),
    (s) => registerBulkGetTools(s, mockClient),
    (s) => registerResolveAddressesTools(s, mockClient),
  ]);
}
