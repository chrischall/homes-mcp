#!/usr/bin/env node
// homes-mcp entrypoint.
//
// Boot sequence:
//   1. Construct a FetchproxyTransport. Its port is left unset unless
//      HOMES_WS_PORT overrides it, so @fetchproxy/server applies
//      FETCHPROXY_WS_PORT ?? 37149 — the port the whole fleet shares.
//      The shared fetchproxy Chrome/Safari extension — installed
//      separately, not in this repo — connects here.
//      See https://github.com/chrischall/fetchproxy.
//   2. HomesClient.start() — brings the transport up.
//   3. Register tool handlers against the MCP server.
//   4. Connect the MCP server to stdio for the host client.
//
// The transport outlives the MCP session. On SIGINT/SIGTERM we close it
// so ports/connections don't leak between client restarts.
import { readPortEnv, runMcp } from '@chrischall/mcp-utils';
import { FETCHPROXY_DEFAULT_PORT } from '@chrischall/mcp-utils/fetchproxy';
import { HomesClient } from './client.js';
import { FetchproxyTransport } from './transport-fetchproxy.js';
import { registerSearchTools } from './tools/search.js';
import { registerPropertyTools } from './tools/properties.js';
import { registerMortgageTools } from './tools/mortgage.js';
import { registerCompareTools } from './tools/compare.js';
import { registerAffordabilityTools } from './tools/affordability.js';
import { registerPhotosTools } from './tools/photos.js';
import { registerHealthcheckTools } from './tools/healthcheck.js';
import { registerHistoryTools } from './tools/history.js';
import { registerNearbyTools } from './tools/nearby.js';
import { registerMarketTools } from './tools/market.js';
import { registerSavedTools } from './tools/saved.js';
import { registerRentVsBuyTools } from './tools/rent-vs-buy.js';
import { registerByAddressTools } from './tools/by-address.js';
import { createSessionRegistry } from '@chrischall/mcp-utils/session';
import { registerSessionsTools } from './tools/sessions.js';
import { registerBulkGetTools } from './tools/bulk-get.js';
import { registerResolveAddressesTools } from './tools/resolve-addresses.js';

const VERSION = '2.2.0'; // x-release-please-version

// Shared strict port parser: integer 1–65535, or undefined on anything
// unset/unparseable. Unset leaves the port to @fetchproxy/server
// (FETCHPROXY_WS_PORT ?? 37149); passing 37149 here would defeat that.
const port = readPortEnv('HOMES_WS_PORT');

const transport = new FetchproxyTransport({ port, version: VERSION });

// client.start() before runMcp: auth is per-request so tools/list succeeds without a signed-in tab.
const client = new HomesClient({ transport });
await client.start();

const sessions = createSessionRegistry();

await runMcp({
  name: 'homes-mcp',
  version: VERSION,
  banner:
    `[homes-mcp] v${VERSION} — WebSocket bridge via @fetchproxy/server on 127.0.0.1:${port ?? readPortEnv('FETCHPROXY_WS_PORT', FETCHPROXY_DEFAULT_PORT)}. ` +
    'Install the ContextMint Bridge extension (see https://github.com/nullnet-app/contextmint-bridge/releases) ' +
    'and sign into homes.com. This project was developed and is maintained by AI (Claude). ' +
    'Use at your own discretion.',
  tools: [
    (server) => registerSearchTools(server, client),
    (server) => registerPropertyTools(server, client),
    (server) => registerMortgageTools(server),
    (server) => registerCompareTools(server, client),
    (server) => registerAffordabilityTools(server),
    (server) => registerPhotosTools(server, client),
    (server) => registerHealthcheckTools(server, client),
    (server) => registerHistoryTools(server, client),
    (server) => registerNearbyTools(server, client),
    (server) => registerMarketTools(server, client),
    (server) => registerSavedTools(server, client),
    (server) => registerRentVsBuyTools(server),
    (server) => registerByAddressTools(server, client),
    (server) => registerSessionsTools(server, sessions),
    (server) => registerBulkGetTools(server, client),
    (server) => registerResolveAddressesTools(server, client),
  ],
  shutdown: { onSignal: () => client.close() },
});
