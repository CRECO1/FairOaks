/**
 * Constant-time string equality for shared secrets, for code that runs in the middleware.
 * The middleware runs on the edge runtime, which has no Node `crypto.timingSafeEqual`, so lib/secret-compare.ts cannot be used
 * there. Same contract: empty or missing on either side is never equal; the length is compared first (that only leaks the length).
 */
export function safeEqualEdge(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const enc = new TextEncoder();
  const x = enc.encode(a), y = enc.encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}
