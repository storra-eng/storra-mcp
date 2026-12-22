/**
 * Anthropic's published outbound IPv4 ranges: https://platform.claude.com/docs/en/api/ip-addresses (read 22 Dec 2026).
 * Every Claude user's connector calls arrive from these shared addresses, so a per-IP rate limit would give all of
 * them one budget between them. They say a request came through Anthropic, not who sent it: use them to pick the
 * rate limit, never as access control. Connectors are IPv4 only, so there is no IPv6 range to list.
 */
const ANTHROPIC_EGRESS_CIDRS = ["160.79.104.0/21", "153.61.208.0/20"];

function ipv4ToInt(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  if (octets.some((o) => o > 255)) return null;
  return octets.reduce((n, o) => n * 256 + o, 0);
}

const RANGES = ANTHROPIC_EGRESS_CIDRS.map((cidr) => {
  const [base, bits] = cidr.split("/");
  const start = ipv4ToInt(base)!;
  return { start, end: start + 2 ** (32 - Number(bits)) - 1 };
});

/** Whether `ip` (the `cf-connecting-ip` header) is one of Anthropic's shared outbound addresses. */
export function isAnthropicEgress(ip: string | null | undefined): boolean {
  const n = ip ? ipv4ToInt(ip) : null;
  return n !== null && RANGES.some((r) => n >= r.start && n <= r.end);
}
