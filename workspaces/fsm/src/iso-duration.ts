const PATTERN = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/;
const UNITS_MS = [604_800_000, 86_400_000, 3_600_000, 60_000, 1_000] as const;

/** Reads the ISO 8601 durations of timeouts: weeks, days, hours, minutes, seconds. */
class IsoDuration {
  /**
   * The milliseconds of `text`, or `undefined` when it is not such a duration or is zero. Years
   * and months are left out: their length depends on the calendar.
   */
  toMs(text: string): number | undefined {
    const match = PATTERN.exec(text);
    if (match === null || text === 'P' || text.endsWith('T')) {
      return undefined;
    }
    let total = 0;
    UNITS_MS.forEach((unit, index) => {
      const part = match[index + 1];
      total += part === undefined ? 0 : Number(part) * unit;
    });
    return total > 0 ? Math.round(total) : undefined;
  }
}

/** The one reader of the package; never exported from it. */
export const isoDuration = new IsoDuration();
