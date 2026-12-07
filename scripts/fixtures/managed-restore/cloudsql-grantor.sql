SET LOCAL ROLE after_owner;
GRANT SELECT ON private.empty TO fixture_reader;
SELECT pg_catalog.json_build_object('acting',current_user,'grantors', (
  SELECT pg_catalog.json_agg(pg_catalog.pg_get_userbyid(a.grantor) ORDER BY a.grantor)
  FROM pg_catalog.pg_class c CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
  WHERE c.oid='private.empty'::regclass AND a.grantee='fixture_reader'::regrole AND a.privilege_type='SELECT' AND NOT a.is_grantable
))::text;
REVOKE SELECT ON private.empty FROM fixture_reader;
SELECT pg_catalog.to_json(NOT EXISTS (
  SELECT FROM pg_catalog.pg_class c CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
  WHERE c.oid='private.empty'::regclass AND a.grantee='fixture_reader'::regrole AND a.privilege_type='SELECT'
))::text;
RESET ROLE;
