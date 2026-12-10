-- Cloud SQL stand-in: the provider installs pg_trgm members under the administrator
-- that created the extension (measured on Cloud SQL for PostgreSQL 17). A stock
-- server gives a trusted extension's members to the bootstrap superuser, so the
-- stand-in reassigns them, as the bootstrap, right after the restore creates pg_trgm.
DO $$
DECLARE member record;
BEGIN
  FOR member IN SELECT d.classid::regclass AS catalog, d.objid FROM pg_catalog.pg_depend d
    JOIN pg_catalog.pg_extension e ON d.refclassid = 'pg_catalog.pg_extension'::regclass AND d.refobjid = e.oid
    WHERE e.extname = 'pg_trgm' AND d.deptype = 'e'
      -- An implicit array type follows its element type.
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_type a WHERE d.classid = 'pg_catalog.pg_type'::regclass AND a.typarray = d.objid)
    ORDER BY 1, 2 LOOP
    EXECUTE CASE member.catalog
      WHEN 'pg_proc'::regclass THEN pg_catalog.format('ALTER ROUTINE %s OWNER TO postgres', member.objid::regprocedure)
      WHEN 'pg_type'::regclass THEN pg_catalog.format('ALTER TYPE %s OWNER TO postgres', member.objid::regtype)
      WHEN 'pg_operator'::regclass THEN pg_catalog.format('ALTER OPERATOR %s OWNER TO postgres', member.objid::regoperator)
      WHEN 'pg_opclass'::regclass THEN (SELECT pg_catalog.format('ALTER OPERATOR CLASS %I.%I USING %I OWNER TO postgres', n.nspname, c.opcname, a.amname)
        FROM pg_catalog.pg_opclass c JOIN pg_catalog.pg_namespace n ON n.oid = c.opcnamespace JOIN pg_catalog.pg_am a ON a.oid = c.opcmethod WHERE c.oid = member.objid)
      WHEN 'pg_opfamily'::regclass THEN (SELECT pg_catalog.format('ALTER OPERATOR FAMILY %I.%I USING %I OWNER TO postgres', n.nspname, f.opfname, a.amname)
        FROM pg_catalog.pg_opfamily f JOIN pg_catalog.pg_namespace n ON n.oid = f.opfnamespace JOIN pg_catalog.pg_am a ON a.oid = f.opfmethod WHERE f.oid = member.objid)
    END;
  END LOOP;
END$$;
