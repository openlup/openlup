---
kind: fix
audience: npm
---
New full starter extractions verify installed release inputs before creating a
thin storefront. Finish any pending upgrade, remove duplicate OpenLup packages
and run `npm ci` in the parent. Check `./lifecycle origin` in the new skeleton.
If an older skeleton reports a null version, retain it and port your changes
into a fresh extraction of the matching release.
