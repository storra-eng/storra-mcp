import { describe, expect, it } from "vitest";
import { isAnthropicEgress } from "../src/sharedEgress.ts";

describe("isAnthropicEgress", () => {
  it.each(["160.79.104.0", "160.79.111.255", "153.61.208.0", "153.61.223.255"])("includes %s", (ip) => {
    expect(isAnthropicEgress(ip)).toBe(true);
  });

  it.each([
    "160.79.103.255",
    "160.79.112.0",
    "153.61.207.255",
    "153.61.224.0",
    "34.162.46.92", // phased out
    "2607:6bc0::1",
    "160.79.104",
    "160.79.104.999",
    "160.79.104.1, 203.0.113.9",
    "",
    null,
    undefined,
  ])("excludes %s", (ip) => {
    expect(isAnthropicEgress(ip)).toBe(false);
  });
});
