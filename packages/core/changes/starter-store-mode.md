---
kind: feature
audience: npm
---
A starter configuration now names its `mode`: `demo` or `test_store`. The
database carries the same fact, and the host, the scheduled and operator
commands, connected settings and the installer refuse a database of another
store before they write. A test store shows "Test store. No real payment is
taken." on each page and in each e-mail, and asks search engines not to index it.
A store with `mode` uses the payment simulator only. `mode: 'live'` is reserved
and refused.

Migration: No change is required. The managed upgrade leaves
`owned/store.config.ts` untouched, and a configuration with
`legal.demoOnly: true` keeps working. It is warned, not protected, until it sets
`mode`. The warning is one line on stderr that starts with `warning:` and names
`store_marker_missing` or `payment_test_key_required`. With `./lifecycle up`, it is
in the log of the application container.

Replace `legal.demoOnly: true` with `mode: 'demo'` only when the local installer
created the database and no payment adapter is mounted. An unmarked or foreign
database, a mounted adapter and `paymentRailMode: 'live'` then stop the store
instead of a warning. A configuration with both fields is refused with
`starter_configuration_invalid`. There is no supported move for other stores, and
no route from a demo database to a test store. Start a test store with its own
configuration and database.

Before you use `mode: 'test_store'`, replace the first paragraph under
"This application" in `AGENTS.md` with the text of the updated template, or add:
"The owner may deploy this store. Use only test keys. Send e-mail only to
approved test recipients. Never change `mode`. Never point the store at another
database by editing an address. Do not edit the database comment. The mode gives
no permission of its own: deploying still needs the owner's request."
