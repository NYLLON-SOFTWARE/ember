// The one piece of node:url the Worker uses (workspace.ts), typed here rather than by bringing all of
// @types/node's globals in beside @cloudflare/workers-types'.
declare module "node:url" {
  /** `domain` with its labels in punycode, xn--, in their own letters, or "" if it isn't a domain. */
  export function domainToUnicode(domain: string): string;
}
