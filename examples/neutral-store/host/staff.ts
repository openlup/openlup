import { assertOperatorInvitationTtl, type OperatorIdentityDirectoryPort, type OperatorInvitationStore } from '@openlup/platform/identity';

export interface TrustedStaff {
  directory: OperatorIdentityDirectoryPort;
  invitations: OperatorInvitationStore;
  redirectTo: string;
  ttlSeconds: number;
}

// Host owns the directory, membership authority and authenticated acceptance.
export function staffBindings(host: TrustedStaff) {
  assertOperatorInvitationTtl(host.ttlSeconds);
  return {
    async inviteOperator(input: { actorPrincipalId: string; email: string; role: 'admin' | 'distributor' }) {
      const { principalId } = await host.directory.ensurePrincipal({ email: input.email, redirectTo: host.redirectTo });
      const result = await host.invitations.issue({ ...input, targetPrincipalId: principalId, ttlSeconds: host.ttlSeconds });
      return 'membershipState' in result ? { ok: true as const, principalId: result.principalId }
        : { ok: false as const, code: result.code };
    },
    removeOperator: host.invitations.remove.bind(host.invitations),
  };
}
