---
kind: fix
audience: npm
---
Price reads now compare price windows in microseconds, as PostgreSQL stores
them. Before, a price that starts less than a millisecond after the quote's
time could already apply, and the price it replaces could already be over.
