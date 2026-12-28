/** Run by the database owner with the psql variable `email`. Returns how many administrators have the address.
 * Only an active or validly invited administrator gets the rosters. A withdrawn entry stays withdrawn. */
export const operatorRosterSql = `WITH operator AS (
  SELECT p.principal_id FROM public.platform_human_principals p
  WHERE lower(btrim(p.email)) = lower(btrim(:'email'))
    AND (EXISTS (SELECT 1 FROM public.platform_human_memberships m WHERE m.principal_id = p.principal_id
        AND m.role = 'admin' AND m.membership_state = 'active')
      OR EXISTS (SELECT 1 FROM public.identity_operator_invitations i WHERE i.principal_id = p.principal_id
        AND i.role = 'admin' AND i.phase = 'invited' AND i.expires_at > now()
        AND NOT EXISTS (SELECT 1 FROM public.platform_human_memberships rm WHERE rm.principal_id = p.principal_id
          AND rm.role = 'admin' AND rm.membership_state = 'revoked' AND rm.membership_revoked_at >= i.invited_at)))
    AND NOT EXISTS (SELECT 1 FROM public.platform_control_operators c WHERE c.principal_id = p.principal_id)
), orders AS (INSERT INTO public.commerce_operators (id, label) SELECT principal_id, 'Store operator' FROM operator ON CONFLICT DO NOTHING
), support AS (INSERT INTO public.platform_communication_operators (principal_id, active) SELECT principal_id, true FROM operator ON CONFLICT DO NOTHING)
SELECT count(*) FROM operator;
`;
