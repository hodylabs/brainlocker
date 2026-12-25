/**
 * The three facts under a setup screen (`installer/src/valuePanel.ts`): which
 * screens carry them, in what order, and with what mark. The render lives in
 * `main.ts` and cannot be imported outside a webview.
 */
import { describe, it, expect } from "vitest";
import { FACT_SCREENS, STAT_ICONS, STAT_KEYS } from "../../installer/src/valuePanel";
import { SCREEN_STEPS, type ScreenName } from "../../installer/src/steps";
import { en } from "../../installer/src/i18n/en";
import { it as itCatalog } from "../../installer/src/i18n/it";

/** Every screen `main.ts` can render, from the rail's own list. */
const ALL_SCREENS = Object.keys(SCREEN_STEPS) as ScreenName[];

/** The screens that must never draw the strip, and why, in one place. */
const SILENT: ScreenName[] = [
  // Real status on screen, or the payoff.
  "progress",
  "progressFailed",
  "details",
  // Launch modes, not onboarding.
  "workerUpdate",
  "rotation",
  "stalePassword",
];

describe("the three facts", () => {
  it("are on every screen but the silent ones", () => {
    expect([...FACT_SCREENS, ...SILENT].sort()).toEqual(ALL_SCREENS.sort());
  });

  it("are translated", () => {
    for (const key of STAT_KEYS) {
      const leaf = key.split(".")[1] as keyof typeof en.value;
      expect(en.value[leaf], key).toBeTruthy();
      expect(itCatalog.value[leaf], key).toBeTruthy();
      expect(itCatalog.value[leaf], key).not.toBe(en.value[leaf]);
    }
  });

  it("reads the three facts in the order the strip draws them", () => {
    expect(STAT_KEYS).toEqual(["value.statSetup", "value.statCost", "value.statData"]);
  });

  it("gives every fact its own mark", () => {
    // The strip is a row rather than a stack now, so the marks are what keep
    // the three facts from reading as one run-on line. A key without one
    // would render as a gap in the row, which is the kind of thing that only
    // shows up in a screenshot of the one screen somebody happened to take.
    for (const key of STAT_KEYS) expect(STAT_ICONS[key], key).toBeTruthy();
    expect(Object.keys(STAT_ICONS).sort()).toEqual([...STAT_KEYS].sort());
  });
});
