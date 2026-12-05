- The starter’s `states:sheet` script generates a fixture-mode contact sheet covering every named storefront state at 320 px and 1280 px (desktop). It reports coverage gaps as warnings and refuses hosts without the fixture marker.

Migration: If you customized `package.json`, add `"states:sheet": "node --experimental-strip-types browser/states-sheet.ts"` to `scripts`. The new managed file `browser/states-sheet.ts` arrives with the upgrade.
