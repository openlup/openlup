Governed draft creation now seals its retained order, receipt, promotion and
draft-created event. Apply the migration through the platform runner. It checks
retained provenance and installation authority before recording the forward.
If older rows contain unproven provenance, use the owner lookup and repair
procedure in the data and migrations guide before retrying.
