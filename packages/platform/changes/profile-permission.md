---
kind: fix
audience: npm
---
- Recheck native PostgreSQL newsletter permission before provider subscribe
  and update calls. Preserve suppression across subsequent preference edits.

Migration: Apply `20261219231809_account_sync_grant.sql` before upgrading
native workers. Record an explicit local grant before queuing positive membership
work. Custom stores can implement `CommunicationSyncStore.canDispatchMarketing`
to recheck eligibility after claim. Existing custom stores keep their policy.
