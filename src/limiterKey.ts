/** The eight groups of an IPv6 address as numbers, or null when `ip` is not one. */
function ipv6Groups(ip: string): number[] | null {
  // A dotted IPv4 tail ("::ffff:192.0.2.1") is the last two groups.
  const text = ip.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_, a, b, c, d) =>
    [(Number(a) << 8) | Number(b), (Number(c) << 8) | Number(d)].map((n) => n.toString(16)).join(":"),
  );
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const [head, tail = []] = halves.map((half) => (half ? half.split(":") : []));
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = [...head, ...Array<string>(missing).fill("0"), ...tail];
  return groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g)) ? groups.map((g) => parseInt(g, 16)) : null;
}

/**
 * What a client's requests are counted under: its IPv4 address, or the /64 its IPv6 address is in, which is what one
 * site is normally given. An IPv4 address written as IPv6 counts as the IPv4 one. No address at all is "unknown".
 */
export function limiterKey(ip: string | null | undefined): string {
  if (!ip) return "unknown";
  const groups = ip.includes(":") ? ipv6Groups(ip) : null;
  if (!groups) return ip;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff)
    return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join(".");
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(":")}::/64`;
}
