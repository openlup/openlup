---
kind: fix
audience: npm
---
Review requests, their follow-ups and one-time reorder reminders now wait for
all current parcels to arrive with tracking evidence. The planner and dispatch
claim count from the last arrival and ignore superseded parcels.

Migration: Apply `20261219231810_retention_delivery_window.sql`. Existing
message windows, winback policy, intent keys and permissions stay unchanged.
