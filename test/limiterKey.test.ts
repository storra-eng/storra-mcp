import { describe, expect, it } from "vitest";
import { limiterKey } from "../src/limiterKey.ts";

describe("limiterKey", () => {
  it.each([
    ["203.0.113.9", "203.0.113.9"],
    ["2001:db8:1:2::1", "2001:db8:1:2::/64"],
    ["2001:db8:1:2:ffff:ffff:ffff:ffff", "2001:db8:1:2::/64"],
    ["2001:0DB8:0001:0002::5", "2001:db8:1:2::/64"],
    ["2001:db8::1", "2001:db8:0:0::/64"],
    ["::1", "0:0:0:0::/64"],
    ["2001:db8:1:2::", "2001:db8:1:2::/64"],
    ["::ffff:160.79.106.35", "160.79.106.35"],
    ["::ffff:a04f:6a23", "160.79.106.35"],
    [null, "unknown"],
    ["", "unknown"],
  ])("%s counts as %s", (ip, key) => {
    expect(limiterKey(ip)).toBe(key);
  });

  it("tells two /64s apart", () => {
    expect(limiterKey("2001:db8:1:2::1")).not.toBe(limiterKey("2001:db8:1:3::1"));
  });
});
