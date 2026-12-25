import { DEFAULTS } from "../../src/config";

/** For the tests of the inherited merge, replace and contradiction paths: they are off by default (AUTO_REWRITE_SIMILAR). */
(DEFAULTS as { AUTO_REWRITE_SIMILAR: string }).AUTO_REWRITE_SIMILAR = "on";
