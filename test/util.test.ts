import { describe, expect, it } from "vitest";
import { knownZone, toEtIso, todayEt, tzForVenue, utcToZonedIso, wallTimeToUtcMs } from "../src/util";

describe("tzForVenue", () => {
  it("uses zip3 overrides ahead of state defaults", () => {
    expect(tzForVenue("TX", "79936")).toBe("America/Denver"); // El Paso
    expect(tzForVenue("FL", "32401")).toBe("America/Chicago"); // panhandle
    expect(tzForVenue("TN", "37902")).toBe("America/New_York"); // Knoxville, east TN
    expect(tzForVenue("KY", "42101")).toBe("America/Chicago"); // west KY
    expect(tzForVenue("IN", "46383")).toBe("America/Chicago"); // NW IN
    expect(tzForVenue("SD", "57702")).toBe("America/Denver"); // west SD
    expect(tzForVenue("ID", "83814")).toBe("America/Los_Angeles"); // north ID
  });

  it("falls back to state defaults, including the special states", () => {
    expect(tzForVenue("TX", "75116")).toBe("America/Chicago");
    expect(tzForVenue("TN", "38101")).toBe("America/Chicago");
    expect(tzForVenue("KY", "40202")).toBe("America/New_York");
    expect(tzForVenue("AZ", "85018")).toBe("America/Phoenix");
    expect(tzForVenue("ID", "83702")).toBe("America/Boise");
    expect(tzForVenue("HI", "96813")).toBe("Pacific/Honolulu");
    expect(tzForVenue("PA", "19130")).toBe("America/New_York");
  });

  it("handles ZIP+4 strings and missing zips", () => {
    expect(tzForVenue("TX", "75116-3099")).toBe("America/Chicago");
    expect(tzForVenue("TX", "79936-1234")).toBe("America/Denver");
    expect(tzForVenue("CA", null)).toBe("America/Los_Angeles");
    expect(tzForVenue(null, null)).toBe("America/New_York");
  });

  it("returns null from knownZone for blank, placeholder, and foreign states", () => {
    expect(knownZone(null, null)).toBeNull();
    expect(knownZone("", "")).toBeNull();
    expect(knownZone("  ", null)).toBeNull();
    expect(knownZone("BC", "V5K")).toBeNull();
    expect(knownZone("ca", null)).toBe("America/Los_Angeles");
    expect(knownZone(" CA ", null)).toBe("America/Los_Angeles");
    // Payload tuples are untyped: non-string values locate nothing.
    expect(knownZone(6 as unknown as string, 79936 as unknown as string)).toBeNull();
    // A zip3 override locates the venue even without a state.
    expect(knownZone(null, "79936")).toBe("America/Denver");
  });

  it("takes a caller-supplied fallback for unknown venues", () => {
    expect(tzForVenue("  ", null, "America/Los_Angeles")).toBe("America/Los_Angeles");
    expect(tzForVenue(null, null, "Pacific/Honolulu")).toBe("Pacific/Honolulu");
    expect(tzForVenue("TX", "79936", "America/Los_Angeles")).toBe("America/Denver");
  });
});

describe("toEtIso", () => {
  it("converts an El Paso 7pm kickoff to 9pm ET", () => {
    expect(toEtIso("2026-10-02T19:00:00", tzForVenue("TX", "79936"))).toBe(
      "2026-10-02T21:00:00-04:00",
    );
  });

  it("uses the -05:00 offset for a December Central kickoff", () => {
    expect(toEtIso("2026-12-04T19:00:00", "America/Chicago")).toBe("2026-12-04T20:00:00-05:00");
  });

  it("handles Arizona's fixed offset on both sides of DST", () => {
    expect(toEtIso("2026-09-11T19:00:00", "America/Phoenix")).toBe("2026-09-11T22:00:00-04:00");
    expect(toEtIso("2026-12-11T19:00:00", "America/Phoenix")).toBe("2026-12-11T21:00:00-05:00");
  });

  it("is correct on the days around DST transitions", () => {
    // US DST 2026: begins March 8, ends November 1.
    expect(toEtIso("2026-03-07T19:00:00", "America/Chicago")).toBe("2026-03-07T20:00:00-05:00");
    expect(toEtIso("2026-03-08T19:00:00", "America/Chicago")).toBe("2026-03-08T20:00:00-04:00");
    expect(toEtIso("2026-10-31T19:00:00", "America/Chicago")).toBe("2026-10-31T20:00:00-04:00");
    expect(toEtIso("2026-11-01T13:00:00", "America/Chicago")).toBe("2026-11-01T14:00:00-05:00");
  });

  it("rolls the date forward for late Hawaii kickoffs", () => {
    expect(toEtIso("2026-09-05T19:00:00", "Pacific/Honolulu")).toBe("2026-09-06T01:00:00-04:00");
  });
});

describe("wallTimeToUtcMs and utcToZonedIso", () => {
  it("round-trips a wall time through UTC", () => {
    const utc = wallTimeToUtcMs("2026-08-22T13:00:00", "America/New_York");
    expect(utc).toBe(Date.UTC(2026, 7, 22, 17, 0, 0));
    expect(utcToZonedIso(utc, "America/New_York")).toBe("2026-08-22T13:00:00-04:00");
  });

  it("accepts strings without seconds and rejects garbage", () => {
    expect(wallTimeToUtcMs("2026-08-22T13:00", "America/New_York")).toBe(
      Date.UTC(2026, 7, 22, 17, 0, 0),
    );
    expect(() => wallTimeToUtcMs("TBD", "America/New_York")).toThrow();
  });

  it("rejects zone-qualified, suffixed, and impossible datetimes loudly", () => {
    expect(() => wallTimeToUtcMs("2026-09-04T19:00:00Z", "America/Chicago")).toThrow();
    expect(() => wallTimeToUtcMs("2026-09-04T19:00:00-04:00", "America/Chicago")).toThrow();
    expect(() => wallTimeToUtcMs("2026-09-04T19:00:00garbage", "America/Chicago")).toThrow();
    expect(() => wallTimeToUtcMs("2026-02-30T19:00:00", "America/Chicago")).toThrow();
    expect(() => wallTimeToUtcMs("2026-09-04T25:00:00", "America/Chicago")).toThrow();
  });
});

describe("todayEt", () => {
  it("formats a UTC instant as an ET calendar date", () => {
    // 2026-08-10T02:30Z is still 2026-08-09 in ET.
    expect(todayEt(Date.UTC(2026, 7, 10, 2, 30))).toBe("2026-08-09");
    expect(todayEt(Date.UTC(2026, 7, 10, 12, 0))).toBe("2026-08-10");
  });
});
