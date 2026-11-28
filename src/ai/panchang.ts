import {
  Observer,
  getPanchangam,
  getUpcomingFestivals as findUpcomingFestivals,
  tithiNames,
  type Festival,
} from "@ishubhamx/panchangam-js";

/** A place on Earth, in degrees and metres above sea level. */
export type Location = {
  latitude: number;
  longitude: number;
  altitude?: number;
};

/** Ujjain, the default observer. */
export const UJJAIN: Location = {
  latitude: 23.1765,
  longitude: 75.7885,
  altitude: 494,
};

/** India Standard Time, in minutes east of UTC. */
export const IST_OFFSET_MINUTES = 330;

export type PanchangOptions = {
  /** The moment to describe. Defaults to now. */
  date?: Date;
  /** Where to observe from. Defaults to {@link UJJAIN}. */
  location?: Location;
  /**
   * Minutes EAST of UTC (330 for IST). This is the opposite sign of
   * `Date#getTimezoneOffset()`. Defaults to {@link IST_OFFSET_MINUTES}.
   */
  timezoneOffset?: number;
};

export type UpcomingFestivalsOptions = PanchangOptions & {
  /** How many days ahead to look. Defaults to 15. */
  days?: number;
};

const toObserver = ({ latitude, longitude, altitude = 0 }: Location) =>
  new Observer(latitude, longitude, altitude);

/**
 * Today's Panchanga as a short Markdown block (tithi, month and paksha,
 * festivals), ready to be placed into a model prompt.
 */
export function getPanchang(options: PanchangOptions = {}): string {
  const {
    date = new Date(),
    location = UJJAIN,
    timezoneOffset = IST_OFFSET_MINUTES,
  } = options;
  const panchang = getPanchangam(date, toObserver(location), { timezoneOffset });
  return `
### Today's Panchanga:
- Tithi: ${tithiNames[panchang.tithi]}
- Month: ${panchang.masa.isAdhika ? "Adhika " : ""}${panchang.masa.name} (${panchang.paksha} Paksha)
- Festivals Today: ${formatFestivals(panchang.festivals)}
`;
}

/** Festivals in the coming days, one block per festival with dates and tithi. */
export function getUpcomingFestivals(
  options: UpcomingFestivalsOptions = {},
): string {
  const {
    date = new Date(),
    location = UJJAIN,
    timezoneOffset = IST_OFFSET_MINUTES,
    days = 15,
  } = options;
  const upcoming = findUpcomingFestivals({
    date,
    observer: toObserver(location),
    timezoneOffset,
    days,
  });
  return formatFestivals(upcoming, true);
}

function formatFestivals(festivals: Festival[], extended = false) {
  return festivals
    .map((festival) => {
      const {
        name,
        category,
        date,
        description,
        tithi,
        masa,
        startDate,
        endDate,
      } = festival;

      const main = `\n ${name}: ${description}`;
      const secondary = `
  - date (start): ${(startDate || date).toString()}
  - date (end): ${endDate?.toString() || "Not Available"}
  - category: ${category}
  - Tithi: ${tithi == null ? "Not Available" : tithiNames[tithi]}
  - Masa: ${masa || "Not Available"}`;
      return main + (extended ? secondary : "");
    })
    .join(";");
}
