import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tithiNames } from "@ishubhamx/panchangam-js";
import {
  IST_OFFSET_MINUTES,
  UJJAIN,
  getPanchang,
  getUpcomingFestivals,
} from "../src/ai/panchang.js";

// These tests use the real Panchanga library with a fixed clock. They check
// the shape of what the model is told, not astronomical values, so a library
// patch release that refines a calculation does not break them.
describe("getPanchang", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-15T06:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("describes today's tithi, month, paksha and festivals", () => {
    const text = getPanchang();
    expect(text).toContain("### Today's Panchanga:");
    expect(text).toMatch(/- Tithi: \S+/);
    expect(text).toMatch(/- Month: .+ \((Shukla|Krishna) Paksha\)/);
    expect(text).toContain("- Festivals Today:");
  });

  it("reports a tithi that exists in the library's list", () => {
    const tithi = /- Tithi: (\S+)/.exec(getPanchang())![1];
    expect(tithiNames).toContain(tithi);
  });

  it("gives the same answer for the same moment", () => {
    expect(getPanchang()).toBe(getPanchang());
  });

  it("changes as the days change", () => {
    const today = getPanchang();
    vi.setSystemTime(new Date("2026-11-22T06:00:00Z"));
    expect(getPanchang()).not.toBe(today);
  });

  it("uses an explicit date instead of the clock", () => {
    const date = new Date("2026-11-22T06:00:00Z");
    const fromOption = getPanchang({ date });
    expect(fromOption).not.toBe(getPanchang());
    vi.setSystemTime(date);
    expect(fromOption).toBe(getPanchang());
  });

  it("defaults to Ujjain and IST", () => {
    expect(getPanchang()).toBe(
      getPanchang({
        location: UJJAIN,
        timezoneOffset: IST_OFFSET_MINUTES,
      }),
    );
  });

  it("accepts a location without an altitude", () => {
    const text = getPanchang({ location: { latitude: 28.61, longitude: 77.21 } });
    expect(text).toContain("### Today's Panchanga:");
  });
});

describe("getUpcomingFestivals", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-15T06:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("lists festivals with their dates in the extended format", () => {
    const text = getUpcomingFestivals();
    expect(typeof text).toBe("string");
    expect(text).toContain("date (start):");
    expect(text).toContain("category:");
  });

  it("looks further ahead when asked for more days", () => {
    const short = getUpcomingFestivals({ days: 1 });
    const long = getUpcomingFestivals({ days: 60 });
    expect(long.length).toBeGreaterThan(short.length);
  });

  it("picks the same festivals whatever the machine's timezone is", () => {
    // The dates are printed in the machine's timezone, so compare only the
    // festival lines, not the "date (...)" lines.
    const festivalLines = (text: string) =>
      text.split("\n").filter((line) => !line.includes("date ("));
    const before = festivalLines(getUpcomingFestivals());
    vi.stubEnv("TZ", "America/Los_Angeles");
    expect(festivalLines(getUpcomingFestivals())).toEqual(before);
  });
});
