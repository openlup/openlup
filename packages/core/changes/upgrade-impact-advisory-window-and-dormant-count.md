---
kind: fix
audience: npm
---

- Filter `sqlAndSettingsDelta.portableAdvisories` in `openlup-context impact` to advisories whose `introducedIn` falls within the traversed upgrade window, and report `hiddenDormantSubpathsCount` when dormant new-domain subpaths are hidden.
