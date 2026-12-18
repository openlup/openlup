---
kind: feature
audience: npm
---
Portable search and Customer 360 lookup, search and snapshot now have stable
schemas, types and version constants on `./account-support/read-contracts`.
Portable summary, detail and the combined read port remain experimental.
`stockWaitHealth` and its projection, state and notice types are stable.
The database reader, admin page, operator summary and timeline remain experimental.

Migration: Keep existing imports and v2 payloads. The PostgreSQL report now
refers to the shared read declarations in the read-contracts report. Compare
stock wait evidence at the same observation time without changing alert rules.
Use `./communications` for the stable `runCommunicationsAdapterConformance`
export. Its `./communications/testing` alias remains test support only.
