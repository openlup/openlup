SELECT pg_catalog.json_build_object('actor',current_user,'grants',COALESCE((
  SELECT pg_catalog.json_agg(pg_catalog.json_build_array(pg_catalog.pg_get_userbyid(a.grantor),a.privilege_type,a.is_grantable) ORDER BY a.grantor)
  FROM pg_catalog.pg_class c CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
  WHERE c.oid='private.empty'::regclass AND a.grantee='fixture_reader'::regrole
), '[]'::json))::text;
