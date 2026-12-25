INSERT INTO public.outbox_dormant_event_types VALUES (
  'channel.order.ingested',
  'channels/captured-source',
  'Immutable accepted channel order ingest receipt is retained evidence; no dispatcher command or active handler is registered.',
  '2026-12-25T00:00:00Z',
  '2026-12-25T00:00:00Z'
) ON CONFLICT (event_type) DO NOTHING;
