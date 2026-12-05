- Managed pause timers and account forecasts recognize a pause reopened at the same instant its predecessor closed. Malformed legacy reminder dates affect only their matching windows.

Migration: Apply `supabase/migrations/20261202180004_managed_retention_pause_ties.sql` after the managed retention migration.
