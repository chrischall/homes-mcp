// Fleet annotation rules, read off tools/list (see tests/_tools.ts), plus the
// classifications this server pins.
//
// `destructiveHint` DEFAULTS TO TRUE whenever readOnlyHint is false, so a
// write that forgets to declare it is published as destructive and nothing
// else fails — annotationProblems asserts the key is present.
import { describe, it, expect } from 'vitest';
import { annotationProblems } from '@chrischall/mcp-utils/test';
import { servedTools } from './_tools.js';

// Process-local tools: the calculators and the in-memory session registry.
// Everything else reaches homes.com through the browser bridge.
const LOCAL = new Set([
  'homes_calculate_mortgage',
  'homes_calculate_affordability',
  'homes_estimate_rent_vs_buy',
  'homes_get_session_context',
  'homes_register_session',
  'homes_set_active_session',
]);

// Every write, pinned to its truthful destructive classification.
// Both only touch the process-local, label-only session registry, reach no
// one, and the one piece of prior state they replace (which session is
// active) is restored by homes_set_active_session.
const WRITES: Record<string, boolean> = {
  homes_register_session: false,
  homes_set_active_session: false,
};

describe('tool annotations', () => {
  it('covers the full surface (guards against a registrar being dropped here)', async () => {
    expect(await servedTools()).toHaveLength(21);
  });

  it('meets the fleet annotation rules', async () => {
    expect(annotationProblems(await servedTools())).toEqual([]);
  });

  it('the writes are exactly the pinned set, with their pinned classification', async () => {
    const writes = Object.fromEntries(
      (await servedTools())
        .filter((t) => t.annotations?.readOnlyHint !== true)
        .map((t) => [t.name, t.annotations?.destructiveHint]),
    );
    expect(writes).toEqual(WRITES);
  });

  it('openWorldHint is explicit: false only for process-local tools', async () => {
    const wrong = (await servedTools())
      .filter((t) => t.annotations?.openWorldHint !== !LOCAL.has(t.name))
      .map((t) => t.name);
    expect(wrong).toEqual([]);
  });
});
