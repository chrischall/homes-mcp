import type { McpServer } from "@modelcontextprotocol/server";
import type { ToolServerLike } from "@chrischall/realty-core";
import { mintMeta, withMintMeta, type MintMeta } from "@chrischall/mcp-utils/mint";

/**
 * Context-group hints, published on each tool as `_meta.mint` (the mcp-host
 * context-groups contract, held in `@chrischall/mcp-utils/mint`).
 *
 * homes-mcp declares no `canonical` read: homes.com serves listings, history
 * and the signed-in user's saved homes/searches, none of which carries a date
 * or change feed that answers a "what's new / due / on" ask, and there is no
 * person-scoped subject (child, property, account) to enumerate. Every read is
 * a `lookup`; the local calculators and the label-only session trio are
 * `other`.
 */
export const homeMeta = mintMeta("home");

/**
 * `server` as the `ToolServerLike` realty-core's calculator registrars take,
 * with `hint` merged into the `_meta` of the one tool they register.
 * realty-core's `registerMortgageTool` / `registerAffordabilityTool` take no
 * `_meta` option yet; this adapter goes once they do.
 */
export function withHint(server: McpServer, hint: MintMeta): ToolServerLike {
  return {
    registerTool: (name, config, handler) =>
      (server.registerTool as (n: string, c: unknown, h: unknown) => unknown)(
        name,
        {
          ...config,
          _meta: withMintMeta((config as { _meta?: Record<string, unknown> })._meta, hint),
        },
        handler,
      ),
  };
}
