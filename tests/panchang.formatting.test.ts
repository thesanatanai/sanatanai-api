import { describe, expect, it, vi } from "vitest";

// Festival formatting is checked against hand-made festivals so every branch
// is covered without depending on the calendar.
vi.mock("@ishubhamx/panchangam-js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@ishubhamx/panchangam-js")>();
  return {
    ...original,
    getUpcomingFestivals: vi.fn(() => [
      {
        name: "Pratipada Festival",
        category: "test",
        date: new Date("2026-03-19T00:00:00Z"),
        description: "Falls on the first tithi",
        tithi: 0,
        masa: "Chaitra",
        endDate: new Date("2026-03-20T00:00:00Z"),
      },
      {
        name: "Bare Festival",
        category: "test",
        date: new Date("2026-03-21T00:00:00Z"),
        description: "Has no extra details",
      },
    ]),
  };
});

import { getUpcomingFestivals } from "../src/ai/panchang.js";

describe("festival formatting", () => {
  const text = getUpcomingFestivals();

  it("names the first tithi instead of calling it unavailable", () => {
    expect(text).toContain("Pratipada Festival: Falls on the first tithi");
    expect(text).toContain("- Tithi: Prathama");
    expect(text).toContain("- Masa: Chaitra");
    expect(text).toContain("- date (end): ");
  });

  it("marks missing details as not available", () => {
    const bare = text.split(";")[1];
    expect(bare).toContain("Bare Festival: Has no extra details");
    expect(bare).toContain("- date (end): Not Available");
    expect(bare).toContain("- Tithi: Not Available");
    expect(bare).toContain("- Masa: Not Available");
  });
});
