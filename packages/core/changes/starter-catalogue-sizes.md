---
kind: feature
audience: npm
---
The starter accepts version 4 catalogue drafts and shows the lifecycle of
each published SKU. The example product type offers small and large sizes.
A single SKU can still omit the size axis.

Migration: The managed upgrade preserves `owned/catalogue.ts`. If your copy
matches the 1.16.0 starter, replace it with the new starter copy to use sizes.
For a customized copy, merge the optional size dimension, axis and matching
variant attribute into `starter:item`. Keep your units, validators and packs.
You can keep the previous declaration if you do not need sizes.

Run the installed starter’s `catalogue:check:source` script. Then run
`./lifecycle up` with the original database and catalogue build volume.
The installer versions the declaration with its rules. If startup reports
`starter_catalogue_pack_invalid`, correct the indicated declaration.
For `starter_catalogue_build_invalid`, restore
the matching retained definition and rules. Reopen an older draft and prepare
a new one before publishing. No installed policy change is required.
