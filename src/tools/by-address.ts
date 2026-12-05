import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  FetchproxyBridgeDownError,
  FetchproxyTimeoutError,
  withDeadline,
} from "@chrischall/mcp-utils/fetchproxy";
import { messageOf } from "@chrischall/mcp-utils";
import { addressMatch } from "@chrischall/realty-core";
import {
  HomesHttpError,
  SessionNotAuthenticatedError,
  type HomesClient,
} from "../client.js";
import { homeMeta } from "./hints.js";
import { minifiedResult } from "../mcp.js";
import { extractJsonLd, findGraphNode } from "../page-state.js";
import { locationToSlug } from "../url.js";
import {
  buildSearchPath,
  findListings,
  extractPropertyId,
  validatePriceBand,
  type JsonLdListingItem,
} from "./search.js";
import {
  SMARTSEARCH_AUTOCOMPLETE_PATH,
  buildAutocompleteBody,
  extractAddressCandidates,
  type SmartsearchCandidate,
  type SmartsearchResponse,
} from "./typeahead.js";

/**
 * `homes_get_by_address` — resolve a free-text address into a canonical
 * homes.com property URL + property hash.
 *
 * homes.com indexes properties under an opaque base36-ish hash in the URL
 * (e.g. `/property/<address-slug>/rxrzwg0kjnr32/`), so an agent can't
 * construct a property URL from an address alone — it needs a server-side
 * resolution step. This tool is the resolution step for the cross-site
 * `get_property_canonical_links` unified caller (see compass-mcp,
 * zillow-mcp, redfin-mcp for the matching siblings).
 *
 * Implementation: slugify `{address, city, state, zip}` into a single
 * homes.com location slug and `GET /<slug>/`. homes.com routes this to
 * one of two SSR shapes — same JSON-LD-only contract every other tool
 * uses:
 *
 *   - **Collection redirect.** A `CollectionPage.mainEntity.itemListElement[]`
 *     where the first listing is the address match. This is the common
 *     case — `homes_search_properties` parses the same shape.
 *   - **Detail redirect.** When the address is unambiguous homes.com
 *     skips the search-results step and serves the detail page directly
 *     (single `RealEstateListing` graph node). Same shape as
 *     `homes_get_property`.
 *
 * **Graceful degradation.** When no listing is found — empty results,
 * missing JSON-LD (404-style page), or a generic transport error — we
 * return `{ resolved: false, error: 'no listing found' }` instead of
 * throwing. A bridge timeout or a homes.com block (sign-in / WAF
 * challenge, HTTP 403/429) is not a miss and returns a retryable
 * `status: 'timeout'` / `'blocked'` instead.
 * The unified caller fans out to multiple sites in parallel and needs
 * per-site failures to be partial, not fatal.
 */

export interface ByAddressInput {
  address: string;
  city: string;
  state: string;
  zip?: string;
  /**
   * Optional price band (USD) used ONLY by the search-fallback rung
   * (#46). When set, the city/zip search page the fallback loads is
   * bounded by homes.com's `?price-min=` / `?price-max=` filter — this
   * narrows an ambiguous-address area search so the street-token matcher
   * has fewer, more-relevant candidates to pick from (improves recall on
   * rural / locality-mismatched addresses, and keeps the result set under
   * the ~40-listing SSR cap). When omitted, behaviour is unchanged: the
   * fallback loads the full unbounded area search. The typeahead and slug
   * rungs ignore the band — they resolve a single known address, so a
   * price filter has nothing to narrow there. Validate via
   * `validatePriceBand` before calling.
   */
  price_min?: number;
  price_max?: number;
}

export interface ByAddressResolved {
  url: string;
  property_hash: string;
  street_address: string;
  resolved: true;
  /**
   * Which rung resolved the address. `'typeahead'` — structured
   * smartsearch autocomplete hit (#55, the primary rung). `'slug'` —
   * direct `/<address-slug>/` routing hit. `'search_fallback'` —
   * city/zip search-page fuzzy match (#47). Lets callers see whether
   * they got the structured-API match, a precise routing hit, or a
   * corpus-search guess.
   */
  matched_via: "typeahead" | "slug" | "search_fallback";
}

export interface ByAddressUnresolved {
  resolved: false;
  error: string;
  /**
   * Transport-timeout taxonomy (#64). Present (and `'timeout'`) only when
   * the resolution failed because a fetchproxy transport call timed out /
   * the bridge was down — NOT when homes.com genuinely had no match. A
   * cold-bridge timeout is indistinguishable from a real miss without
   * this discriminator, which is exactly what produced the false
   * "homes.com zero coverage" conclusion. Absent on a genuine miss.
   */
  status?: "timeout" | "blocked";
  /**
   * True alongside `status: 'timeout'` / `'blocked'` — the caller should
   * retry (after clearing the challenge / signing in, for `'blocked'`).
   */
  retryable?: boolean;
}

export type ByAddressResult = ByAddressResolved | ByAddressUnresolved;

/**
 * Build the homes.com address-search path from address parts. Reuses
 * `locationToSlug` so slugification matches every other location-based
 * tool exactly — diacritics stripped, punctuation collapsed to `-`,
 * leading/trailing dashes trimmed.
 *
 * Example: `{ "126 Sleeping Bear Ln", "Lake Lure", "NC", "28746" }` →
 * `/126-sleeping-bear-ln-lake-lure-nc-28746/`.
 */
export function buildAddressSearchPath(input: ByAddressInput): string {
  const joined = [input.address, input.city, input.state, input.zip ?? ""]
    .filter((s) => s && s.trim().length > 0)
    .join(" ");
  const slug = locationToSlug(joined);
  return `/${slug}/`;
}

const UNRESOLVED: ByAddressUnresolved = {
  resolved: false,
  error: "no listing found",
};

/**
 * Transport-timeout outcome for the single path (#64). A cold-bridge
 * fetchproxy timeout / SW eviction in any rung means we genuinely don't
 * know whether homes.com has the listing — distinct from a confirmed
 * miss. Surfaced as a retryable `status: 'timeout'` so a caller (and the
 * unified canonical-URL fan-out) can tell "retry me" from "not on this
 * site", instead of recording a false hard miss.
 */
const BRIDGE_TIMED_OUT: ByAddressUnresolved = {
  resolved: false,
  status: "timeout",
  retryable: true,
  error: "bridge timeout — homes.com did not respond; retry",
};

/**
 * True when homes.com refused to answer rather than having no listing:
 * a sign-in redirect / AWS WAF challenge interstitial
 * (`SessionNotAuthenticatedError`, thrown by the client) or an HTTP
 * 403 / 429. Like a bridge timeout, that is NOT a confirmed coverage
 * gap, so it must never collapse onto `'no listing found'`
 * (chrischall/fleet-audit#133).
 */
export function isBlockedError(err: unknown): boolean {
  return (
    err instanceof SessionNotAuthenticatedError ||
    (err instanceof HomesHttpError && (err.status === 403 || err.status === 429))
  );
}

/**
 * Outcome when every rung missed and at least one was blocked by
 * homes.com. The message carries the client's sign-in / WAF guidance.
 */
function blockedResult(err: unknown): ByAddressUnresolved {
  const detail = messageOf(err);
  return {
    resolved: false,
    status: "blocked",
    retryable: true,
    error:
      `homes.com blocked the request (sign-in, AWS WAF challenge or rate limit) — ` +
      `not a confirmed miss. Open homes.com in your browser, clear any challenge, then retry. ${detail}`,
  };
}

/**
 * True for the two fetchproxy transport-failure errors that mean
 * "we never got an answer" (vs. a genuine empty result): a per-request
 * timeout or a service-worker eviction. Both are retryable and must NOT
 * collapse onto the `'no listing found'` miss sentinel (#64).
 */
function isBridgeTimeout(err: unknown): boolean {
  return (
    err instanceof FetchproxyTimeoutError ||
    err instanceof FetchproxyBridgeDownError
  );
}

/**
 * Pull a `RealEstateListing` directly off the JSON-LD graph. homes.com
 * emits this when an address-search slug resolves unambiguously to a
 * single property — homes.com SSRs the detail page in-place rather than
 * a one-item collection wrapper.
 */
interface DirectListing {
  url?: string;
  "@id"?: string;
  mainEntity?: {
    address?: { streetAddress?: string };
  };
}

function asListingItem(listing: DirectListing): JsonLdListingItem {
  return {
    url: listing.url,
    "@id": listing["@id"],
    mainEntity: listing.mainEntity,
  };
}

/**
 * Minimal client surface the resolver needs: `fetchHtml` for the SSR
 * slug/search rungs and `fetchJson` for the structured typeahead rung.
 * `fetchJson` is optional so a `{ fetchHtml }`-only test double still
 * type-checks — a missing method simply skips the typeahead rung.
 */
export interface ResolveClient {
  fetchHtml: (path: string) => Promise<string>;
  fetchJson?: <T>(
    path: string,
    init?: {
      method?: "GET" | "POST" | "PUT" | "DELETE";
      headers?: Record<string, string>;
      body?: unknown;
      retryOnTimeout?: boolean;
    },
  ) => Promise<T>;
}

/**
 * Run the single-address resolution rungs end-to-end. Three rungs in
 * sequence:
 *
 *   0. **Typeahead rung (#55, PRIMARY).** POST the joined address to the
 *      structured smartsearch autocomplete endpoint
 *      (`/routes/res/consumer/smartsearch/autocomplete/`) and verify
 *      each candidate's street (+ unit) against the input with the
 *      whole-token matcher. The candidates carry the REAL detail URL
 *      (`/property/<slug>/<hash>/`) + opaque hash, so a verified match
 *      resolves precisely. This replaces the slug rung's URL guessing,
 *      which 404s for many real listings → false "no listing found".
 *      A throw / empty / unverifiable result falls through to the SSR
 *      rungs cleanly.
 *   1. **Slug rung.** Slugify `{address, city, state, zip}` →
 *      `GET /<slug>/`. Retained as fallback; routes to a collection or
 *      detail page on success. The result is taken only when its street
 *      whole-token-matches the input (#65) — a guessed slug that routes
 *      to a city collection whose first listing is a DIFFERENT street
 *      would otherwise mask the verified search-fallback. The gate is
 *      waived ONLY for a direct detail-page hit whose JSON-LD omits
 *      `streetAddress` — an unambiguous homes.com resolution with
 *      nothing to verify against. A collection first item with no
 *      street is unverified and falls through (#134).
 *   2. **Search-fallback rung (#47).** When the rungs above return no
 *      listing (404, empty collection, no JSON-LD), fall through to
 *      the city/zip search page (the same path shape `search.ts`
 *      builds via `buildSearchPath`), then address-fuzzy-match the
 *      results. Load-bearing for rural / locality-mismatched
 *      addresses that the slug routing misses.
 *
 * Single- and bulk-address tools MUST go through this helper so a
 * future change to the resolution strategy lands in both at once.
 *
 * Error taxonomy. Non-2xx (other than 403/429) / generic transport
 * errors (`Error('network down')`-style) at any rung are caught and
 * surfaced as the graceful `'no listing found'` outcome (#45) — the
 * unified canonical-URL caller treats the row as "not on this site"
 * rather than a system failure. A fetchproxy bridge timeout / bridge-
 * down error (`FetchproxyTimeoutError` / `FetchproxyBridgeDownError`,
 * #64) is the EXCEPTION: it is NOT a confirmed coverage gap, so a cold-
 * bridge timeout in any rung is tracked, and if no rung resolves the
 * call surfaces a retryable `status: 'timeout'` sentinel instead of
 * `'no listing found'`. A timeout in one rung never masks a genuine
 * resolve in a later rung — only an all-miss outcome is downgraded.
 * A sign-in / AWS WAF challenge (`SessionNotAuthenticatedError`) or an
 * HTTP 403/429 is handled the same way but reported as the retryable
 * `status: 'blocked'`, which takes precedence over `'timeout'` (#133);
 * `rethrowBridgeErrors` rethrows it too.
 *
 * Bulk callers can additionally opt into `rethrowBridgeErrors: true` to
 * have those same bridge timeouts RETHROWN immediately rather than
 * tracked (round-3 zillow #78: bridge timeouts must NEVER be reported as
 * "no listing found" in a 60-row batch summary). The opt-in applies to
 * every rung — a bridge timeout in any rung rethrows before the next
 * rung fires.
 */
export interface ResolveOneAddressOpts {
  rethrowBridgeErrors?: boolean;
  /**
   * Aborted when the caller has stopped waiting (its deadline fired).
   * Checked before every rung, so an abandoned resolution sends no more
   * requests through the user's browser tab (chrischall/fleet-audit#132).
   * An aborted call rejects with {@link ResolveAbortedError}.
   */
  signal?: AbortSignal;
}

/** Thrown by `resolveOneAddress` when `opts.signal` is aborted. */
export class ResolveAbortedError extends Error {
  constructor() {
    super("address resolution abandoned after the deadline");
    this.name = "ResolveAbortedError";
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new ResolveAbortedError();
}

export async function resolveOneAddress(
  client: ResolveClient,
  input: ByAddressInput,
  opts: ResolveOneAddressOpts = {},
): Promise<ByAddressResult> {
  // Validate the optional price band (#46) up front — BEFORE any rung's
  // try/catch — so an invalid band throws a clear "bad input" error
  // rather than being swallowed by a rung catch and masquerading as a
  // graceful `'no listing found'` miss. A bad band is a caller mistake,
  // not a coverage gap.
  validatePriceBand(input);

  // Track whether ANY rung failed with a fetchproxy transport timeout /
  // bridge-down error (#64). If every rung fails to resolve and at least
  // one failed because the bridge never answered, we surface a retryable
  // `status: 'timeout'` rather than the genuine-miss `'no listing found'`
  // sentinel — a cold-bridge timeout is not a confirmed coverage gap.
  let sawBridgeTimeout = false;

  // Same idea for a homes.com block (#133): a sign-in / WAF challenge or
  // HTTP 403/429 in any rung means we never saw an answer. Bulk callers
  // (`rethrowBridgeErrors`) get the error rethrown so the row is labelled;
  // otherwise it's remembered and wins over the miss / timeout outcomes.
  let blockedErr: unknown = undefined;
  const noteBlocked = (err: unknown): void => {
    if (!isBlockedError(err)) return;
    if (opts.rethrowBridgeErrors) throw err;
    blockedErr ??= err;
  };
  const missed = (): ByAddressUnresolved =>
    blockedErr !== undefined
      ? blockedResult(blockedErr)
      : sawBridgeTimeout
        ? BRIDGE_TIMED_OUT
        : UNRESOLVED;

  // Rung 0: structured smartsearch typeahead (#55) — the primary rung.
  // Routes around the slug rung's URL guessing that 404s real listings.
  if (typeof client.fetchJson === "function") {
    throwIfAborted(opts.signal);
    try {
      const resp = await client.fetchJson<SmartsearchResponse>(
        SMARTSEARCH_AUTOCOMPLETE_PATH,
        // Read-only typeahead POST: safe to re-send after a cold-bridge
        // timeout, so opt into fetchproxy 3.2.0's retry (writes never do).
        {
          method: "POST",
          body: buildAutocompleteBody(input),
          retryOnTimeout: true,
        },
      );
      const match = resolveByTypeahead(resp, input);
      if (match.resolved) return match;
    } catch (err) {
      if (opts.rethrowBridgeErrors && isBridgeTimeout(err)) throw err;
      if (isBridgeTimeout(err)) sawBridgeTimeout = true;
      noteBlocked(err);
      // Fall through to the slug rung.
    }
  }

  // Rung 1: slug. Take homes.com's routing result only when its street
  // whole-token-matches the input (#65). The slug rung trusts the first
  // collection item, so a guessed slug that routes to a city collection
  // page whose first listing is a DIFFERENT street would otherwise mask
  // the verified search-fallback. On a street mismatch we fall through to
  // the (verified) search-fallback rung instead of returning the wrong
  // listing.
  const slugPath = buildAddressSearchPath(input);
  throwIfAborted(opts.signal);
  try {
    const html = await client.fetchHtml(slugPath);
    const { result: slug, shape } = parseSlugPage(html, "slug");
    // Apply the #65 whole-token street gate. The ONE exemption: a direct
    // detail-page redirect is an unambiguous homes.com hit whose JSON-LD
    // may omit `streetAddress` (→ `street_address === ''`); there is
    // nothing to falsify, so it is accepted. A collection page's first
    // item with no street (land lots, community cards) is NOT unambiguous
    // — it is an unverified guess and must fall through to the verified
    // search-fallback (chrischall/fleet-audit#134).
    if (
      slug.resolved &&
      ((shape === "direct" && slug.street_address === "") ||
        (slug.street_address !== "" &&
          addressMatch(input.address, slug.street_address).matched))
    ) {
      return slug;
    }
  } catch (err) {
    if (opts.rethrowBridgeErrors && isBridgeTimeout(err)) throw err;
    if (isBridgeTimeout(err)) sawBridgeTimeout = true;
    noteBlocked(err);
    // Fall through to the search rung.
  }

  // Rung 2: city / zip search fallback. Thread the optional price band
  // (#46) into the area search so an ambiguous address resolves against a
  // price-bounded result set — narrows the candidate pool the street-token
  // matcher picks from. Omitted band ⇒ unbounded area search (unchanged).
  const fallbackLocation = buildFallbackLocation(input);
  if (!fallbackLocation) return missed();
  const searchPath = buildSearchPath({
    location: fallbackLocation,
    price_min: input.price_min,
    price_max: input.price_max,
  });
  throwIfAborted(opts.signal);
  try {
    const html = await client.fetchHtml(searchPath);
    const fallback = resolveBySearchFallback(html, input);
    if (fallback.resolved) return fallback;
    // Search page came back but had no fuzzy match. If an EARLIER rung
    // timed out on the bridge or was blocked, this "empty" search page
    // can't downgrade a genuine-unknown to a confirmed miss.
    return blockedErr !== undefined || sawBridgeTimeout ? missed() : fallback;
  } catch (err) {
    if (opts.rethrowBridgeErrors && isBridgeTimeout(err)) throw err;
    if (isBridgeTimeout(err)) sawBridgeTimeout = true;
    noteBlocked(err);
    return missed();
  }
}

/**
 * Hard overall deadline for a single `homes_get_by_address` call (#54).
 * A single address runs at most two fetch rungs, each bounded by the
 * transport's ~30s `fetchTimeoutMs`; without a wrapper that's up to ~60s,
 * which races the MCP client's own deadline. Cap it below that so a hung
 * fetch returns a clean `{ resolved: false, error: 'timeout' }` instead
 * of an infinite hang.
 *
 * `withDeadline` itself now lives in `@fetchproxy/server` (promoted from
 * homes-mcp's local `src/tools/deadline.ts` in fetchproxy#86); only this
 * homes-specific deadline value stays here.
 */
const SINGLE_RESOLVE_DEADLINE_MS = 45_000;

/**
 * Canonical sentinel for a single-call that blew the overall deadline.
 * Carries the same retryable `status: 'timeout'` taxonomy as a per-rung
 * bridge timeout (#64) so callers branch on one shape regardless of
 * whether an individual rung timed out or the whole call ran long.
 */
const TIMED_OUT: ByAddressUnresolved = {
  resolved: false,
  status: "timeout",
  retryable: true,
  error: "timeout",
};

/**
 * `resolveOneAddress` wrapped in a hard overall deadline (#54).
 *
 * Both fetch rungs are individually bounded by the transport's ~30s
 * `fetchTimeoutMs`, but back-to-back that's ~60s — right at the MCP
 * client's request deadline, which is how a single hung
 * `homes_get_by_address` ended up wedging the connection with a
 * `-32001`. Cap the whole resolution below that and return a clean
 * `{ resolved: false, error: 'timeout' }` instead of hanging. The
 * underlying fetch is left to settle in the background; we just stop
 * waiting on it.
 */
export async function resolveOneAddressDeadlined(
  client: ResolveClient,
  input: ByAddressInput,
  deadlineMs: number = SINGLE_RESOLVE_DEADLINE_MS,
  opts: ResolveOneAddressOpts = {},
): Promise<ByAddressResult> {
  // Abort on timeout so the abandoned resolution stops before its next
  // rung instead of carrying on in the background (#132).
  const controller = new AbortController();
  const pending = resolveOneAddress(client, input, {
    ...opts,
    signal: controller.signal,
  });
  // The abandoned promise rejects with ResolveAbortedError; nobody awaits it.
  pending.catch(() => {});
  const outcome = await withDeadline(pending, deadlineMs);
  if (outcome.timedOut) {
    controller.abort();
    return TIMED_OUT;
  }
  return outcome.value;
}

/**
 * Pick the location string handed to `buildSearchPath` for the fallback
 * rung. Prefer `"city, state"` (matches every other location-based
 * tool); fall back to `zip` if `city + state` are absent.
 *
 * City-only or state-only locality shapes are intentionally rejected —
 * a bare `"NC"` or `"Springfield"` produces a state-wide / ambiguous
 * search whose results are too broad for the fuzzy matcher to safely
 * pick from. ZIP-only stays (narrow enough to be useful).
 */
function buildFallbackLocation(input: ByAddressInput): string | null {
  const city = input.city?.trim();
  const state = input.state?.trim();
  if (city && state) return `${city}, ${state}`;
  if (input.zip?.trim()) return input.zip.trim();
  return null;
}

export function resolveListing(
  html: string,
  matchedVia: "typeahead" | "slug" | "search_fallback" = "slug",
): ByAddressResult {
  return parseSlugPage(html, matchedVia).result;
}

/**
 * `resolveListing` plus which page shape produced the hit: `'direct'`
 * (a single RealEstateListing detail page — homes.com resolved the slug
 * unambiguously) or `'collection'` (the first item of a CollectionPage —
 * a guess that needs verifying). `shape` is null on a miss.
 */
function parseSlugPage(
  html: string,
  matchedVia: "typeahead" | "slug" | "search_fallback",
): { result: ByAddressResult; shape: "direct" | "collection" | null } {
  const doc = extractJsonLd(html);
  if (!doc) return { result: UNRESOLVED, shape: null };

  // Detail-page shape: a single RealEstateListing node in the graph.
  const direct = findGraphNode(
    doc,
    "RealEstateListing",
  ) as DirectListing | null;
  if (direct) {
    const item = asListingItem(direct);
    const hash = extractPropertyId(item);
    if (hash) {
      return {
        result: {
          url: item.url ?? item["@id"]?.replace(/[?#].*$/, "") ?? "",
          property_hash: hash,
          street_address: item.mainEntity?.address?.streetAddress ?? "",
          resolved: true,
          matched_via: matchedVia,
        },
        shape: "direct",
      };
    }
  }

  // Collection-page shape: take the first listing.
  const { items } = findListings(doc);
  for (const item of items) {
    const hash = extractPropertyId(item);
    if (!hash) continue;
    return {
      result: {
        url: item.url ?? item["@id"]?.replace(/[?#].*$/, "") ?? "",
        property_hash: hash,
        street_address: item.mainEntity?.address?.streetAddress ?? "",
        resolved: true,
        matched_via: matchedVia,
      },
      shape: "collection",
    };
  }

  return { result: UNRESOLVED, shape: null };
}

/**
 * Parse a city/zip search-fallback page and pick the listing whose
 * street address fuzzy-matches `input.address`. Token-set comparison
 * keyed on normalized alphanumeric segments (street number + name).
 */
function resolveBySearchFallback(
  html: string,
  input: ByAddressInput,
): ByAddressResult {
  const doc = extractJsonLd(html);
  if (!doc) return UNRESOLVED;
  const { items } = findListings(doc);
  if (items.length === 0) return UNRESOLVED;

  let best: { item: JsonLdListingItem; score: number } | null = null;
  for (const item of items) {
    const street = item.mainEntity?.address?.streetAddress;
    if (!street) continue;
    // realty-core `addressMatch` anchors on the street number (every
    // leading-numeric input token must appear verbatim — guards same-name
    // streets at different numbers) and scores token overlap with the
    // strict-majority (> 0.5) threshold. Non-matches return score 0.
    const { matched, score } = addressMatch(input.address, street);
    if (!matched) continue;
    if (!best || score > best.score) best = { item, score };
  }

  // `addressMatch` already enforced the strict-majority bar; a non-null
  // `best` here is a verified match.
  if (!best) return UNRESOLVED;
  const hash = extractPropertyId(best.item);
  if (!hash) return UNRESOLVED;
  return {
    url: best.item.url ?? best.item["@id"]?.replace(/[?#].*$/, "") ?? "",
    property_hash: hash,
    street_address: best.item.mainEntity?.address?.streetAddress ?? "",
    resolved: true,
    matched_via: "search_fallback",
  };
}

/**
 * Verify the structured smartsearch candidates against the input and
 * pick the matching one (#55). Reuses the same whole-token street
 * matcher the search-fallback rung uses (street-number guard + strict-
 * majority token overlap), then layers a UNIT guard on top: if the
 * input names a unit (`Unit 1601`, `#1601`, `Apt 1601`, …), the chosen
 * candidate MUST carry that exact unit — multi-unit buildings return
 * one candidate per unit, and accepting a neighbour unit would point a
 * tracker at the wrong condo. Returns the canonical `'no listing found'`
 * sentinel when nothing verifies (no URL leak).
 */
function resolveByTypeahead(
  resp: SmartsearchResponse | null | undefined,
  input: ByAddressInput,
): ByAddressResult {
  const candidates = extractAddressCandidates(resp);
  if (candidates.length === 0) return UNRESOLVED;

  const wantUnit = unitToken(input.address);

  let best: { candidate: SmartsearchCandidate; score: number } | null = null;
  for (const c of candidates) {
    // The candidate's street line for comparison: prefer the structured
    // `street` (+ explicit `unit`), falling back to the display name. The
    // display already folds in the unit.
    const candidateLine = c.street
      ? `${c.street} ${c.unit ?? ""}`.trim()
      : c.display;

    // Unit guard (layered ON TOP of the matcher). If the input names a
    // unit, the candidate must carry the same one — multi-unit buildings
    // return one candidate per unit. The matcher's street-number anchor
    // catches numeric unit drift, but short/alphanumeric units (e.g.
    // "4B") tokenize away, so this explicit guard stays. Checked first so
    // a wrong-unit candidate can't even reach the scorer.
    if (wantUnit) {
      const gotUnit = c.unit ? c.unit.toLowerCase() : unitToken(c.display);
      if (!gotUnit || gotUnit !== wantUnit) continue;
    }

    // realty-core `addressMatch`: street-number anchor + strict-majority
    // token-overlap (> 0.5). Same bar as the search-fallback rung.
    const { matched, score } = addressMatch(input.address, candidateLine);
    if (!matched) continue;
    if (!best || score > best.score) best = { candidate: c, score };
  }

  if (!best) return UNRESOLVED;
  const c = best.candidate;
  const street = c.street ?? c.display.split(",")[0] ?? "";
  return {
    url: c.url.startsWith("http")
      ? c.url.replace(/[?#].*$/, "")
      : `https://www.homes.com${c.url.replace(/[?#].*$/, "")}`,
    property_hash: c.property_hash,
    street_address: street,
    resolved: true,
    matched_via: "typeahead",
  };
}

/**
 * Extract the unit/apt designator from an address line, lowercased, or
 * null. Matches `Unit 1601`, `Apt 4B`, `Ste 200`, `# 3`, `#1601`. Used
 * by the typeahead verifier to keep multi-unit candidates from
 * collapsing onto the wrong unit.
 */
function unitToken(line: string): string | null {
  const m = line.match(
    /(?:\b(?:unit|apt|apartment|ste|suite|no)\b\.?\s*|#\s*)([a-z0-9-]+)/i,
  );
  return m ? m[1].toLowerCase() : null;
}

export function registerByAddressTools(
  server: McpServer,
  client: HomesClient,
): void {
  server.registerTool(
    "homes_get_by_address",
    {
      title: "Resolve a street address to a homes.com property URL",
      description:
        "Resolve a US street address to its canonical homes.com property URL + opaque property hash. Pass `address` (street), `city`, `state`, and optional `zip`. Walks three rungs: first the structured smartsearch typeahead (POST /routes/res/consumer/smartsearch/autocomplete/ — the primary rung, the same address-suggest API homes.com's search box fires, returning the real /property/<slug>/<hash>/ URL directly), then a slug-routed page (parsing the embedded Schema.org JSON-LD — both the CollectionPage search-results shape and the single-RealEstateListing detail redirect), and finally a city/zip search page with street-token fuzzy match. Every candidate is verified against the input with a whole-token street match (plus a unit guard so a multi-unit building resolves to the exact unit, not a neighbour). Optional `price_min` / `price_max` (USD) bound ONLY the city/zip search-fallback rung — when an address is ambiguous or the typeahead misses and you know the listing's rough price, this narrows the area search (homes.com `?price-min=`/`?price-max=` filter) so the fuzzy matcher picks from fewer, more-relevant candidates; omit for unchanged unbounded behaviour. Returns `{ url, property_hash, street_address, matched_via, resolved: true }` on success — `matched_via` is `'typeahead'` for the structured-API hit, `'slug'` for a direct routing hit, `'search_fallback'` for the search-page fuzzy match — or `{ resolved: false, error: 'no listing found' }` when homes.com has no match (so the higher-level unified canonical-URL lookup can degrade gracefully). A retryable `{ resolved: false, status: 'timeout' | 'blocked', retryable: true }` means homes.com never answered (bridge timeout) or refused (sign-in / AWS WAF challenge / HTTP 403-429) — NOT a confirmed miss; for `blocked`, have the user open homes.com and clear the challenge, then retry. KNOWN FAILURE MODE: rural addresses and very-new construction can still miss because homes.com hasn't indexed them yet. Compare the returned `street_address` against your input to confirm. For larger batches (≥ 3 addresses), prefer `homes_resolve_addresses`. Read-only; safe to call repeatedly.",
      annotations: {
        title: "Resolve a street address to a homes.com property URL",
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      _meta: homeMeta("lookup", { aliases: ["look up an address", "find this house"] }),
      inputSchema: z.object({
        address: z
          .string()
          .describe('Street address (e.g. "126 Sleeping Bear Ln").'),
        city: z.string().describe('City (e.g. "Lake Lure").'),
        state: z.string().describe('2-letter US state code (e.g. "NC").'),
        zip: z
          .string()
          .optional()
          .describe("ZIP code (optional; improves precision when present)."),
        price_min: z
          .number()
          .nonnegative()
          .optional()
          .describe(
            "Optional lower price bound (USD). Applied ONLY to the city/zip search-fallback rung — bounds that area search with homes.com's `?price-min=` filter so an ambiguous address resolves against a narrower candidate set. Ignored by the typeahead/slug rungs (a single known address has nothing to narrow). Omit for unbounded fallback. Must be <= price_max when both are given.",
          ),
        price_max: z
          .number()
          .nonnegative()
          .optional()
          .describe(
            "Optional upper price bound (USD). Applied ONLY to the search-fallback rung (homes.com's `?price-max=` filter). Useful when an address is ambiguous or the typeahead misses and you know the listing's rough price — improves disambiguation/recall. Omit for unbounded fallback.",
          ),
      }),
    },
    async (input) =>
      // #54: cap the whole single-address resolution (slug rung +
      // search-fallback rung, each bounded by the transport's ~30s
      // fetchTimeoutMs) below the MCP client's request deadline. A hung
      // homes.com fetch returns a clean { resolved: false, error:
      // 'timeout' } instead of wedging the connection until the client
      // tears it down with a -32001.
      minifiedResult(await resolveOneAddressDeadlined(client, input)),
  );
}
