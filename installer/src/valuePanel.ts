/**
 * The three facts under a setup screen: how long, how much, whose account.
 *
 * Plain data with no DOM in it, like `steps.ts`, so `test/unit/valuePanel.test.ts`
 * can check it without a webview. `main.ts` renders it.
 */
import type { IconName } from "./icons";
import type { ScreenName } from "./steps";

/**
 * The screens that carry the strip: the ones asking for something. Not the ones
 * with real status or the payoff on them, nor the launch modes, which are not
 * onboarding.
 */
export const FACT_SCREENS: readonly ScreenName[] = [
  // Creating a new brain.
  "welcome",
  "audience",
  "cloudflare",
  "cloudflareWaiting",
  "accountPickerProvision",
  "setupCode",
  "existingBrainGuard",
  "resourceConflictGuard",
  // Connecting to a brain that already exists.
  "connectExisting",
  "searching",
  "accountPickerDiscover",
  "brainPicker",
  "unlockBrain",
  "manualEntry",
  "memberTokenHelp",
  "existingTeam",
  // Shared close.
  "tools",
];

/**
 * The stat line under the composition, in the order it reads.
 *
 * Three keys rather than one sentence: the separator between them is drawn by
 * CSS, so a locale can translate each fact without also having to reproduce
 * the punctuation between them.
 */
export const STAT_KEYS: readonly `value.${string}`[] = [
  "value.statSetup",
  "value.statCost",
  "value.statData",
];

/**
 * One Lucide mark per fact, so the strip reads as three answers rather than as
 * a sentence that has lost its commas. Each mark restates its own fact and
 * nothing else: a clock for how long, a tick for the price, a shield for whose
 * account it lands in.
 */
export const STAT_ICONS: Record<(typeof STAT_KEYS)[number], IconName> = {
  "value.statSetup": "clock",
  "value.statCost": "check",
  "value.statData": "shieldCheck",
};
