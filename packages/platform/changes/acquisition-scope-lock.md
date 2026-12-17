---
kind: fix
audience: npm
---
New subscription drafts using the acquisition adapter protect campaign
selection through commit, including an empty region. A concurrent definition
write can require a fresh quote even if it concerns another region. Saved
receipts retain their original terms.

Migration: Apply the native forward `20261207140022_promotion_scope_lock.sql`
before upgrading the checkout server. The runtime needs execute access to
`public.commerce_lock_promotion_scope()` through the service role. No direct
write grant is required.
