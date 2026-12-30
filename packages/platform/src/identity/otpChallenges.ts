import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  createPostgresRoleFreeTransactionLane,
  type PgQueryExecutor,
  type PostgresDataGatewayEnv,
  type PostgresDataGatewayOptions,
} from "../data/index.js";
import { acceptDirectOperatorInvitationInTransaction } from "./directOperatorInvitationStore.js";
import { generateOtpSalt, generateSixDigitOtp, hashOtpCode, verifyOtpCode } from "./otpHash.js";

const emailFingerprint = (email: string) => createHash("sha256").update(email.trim().toLowerCase(), "utf8").digest("hex");
const randomTokenHash = () => createHash("sha256").update(randomBytes(32)).digest("hex");
const allowedOperatorRole = (role: unknown) => role === "admin" || role === "distributor";
const CUSTOMER_IDENTITY_PRINCIPAL_CONFLICT = "customer_identity_principal_conflict";

function isCustomerIdentityPrincipalConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const pgError = error as { code?: unknown; message?: unknown; constraint?: unknown };
  if (pgError.code !== "23505") return false;
  const message = typeof pgError.message === "string" ? pgError.message : "";
  const constraint = typeof pgError.constraint === "string" ? pgError.constraint : "";
  return message.includes(CUSTOMER_IDENTITY_PRINCIPAL_CONFLICT) || constraint === CUSTOMER_IDENTITY_PRINCIPAL_CONFLICT;
}

export type OtpIssueResult =
  | { readonly deliverable: false }
  | { readonly deliverable: true; readonly email: string; readonly code: string; readonly expiresAt: string };

export type OtpVerifyResult =
  | { readonly ok: true; readonly principalId: string; readonly email: string; readonly role?: string }
  | { readonly ok: false; readonly reason: "invalid_or_expired" | "locked"; readonly remainingAttempts?: number };

export interface CustomerOtpChallengePort {
  issueCode(email: string): Promise<OtpIssueResult>;
  verifyCode(input: { email: string; code: string }): Promise<OtpVerifyResult>;
  close(): Promise<void>;
}

export interface OperatorOtpChallengePort {
  issueCode(email: string): Promise<OtpIssueResult>;
  verifyCode(input: { email: string; code: string }): Promise<OtpVerifyResult>;
  close(): Promise<void>;
}

/** PostgreSQL-backed salted HMAC-SHA256 6-digit OTP store for customers. */
export function createPostgresCustomerOtpStore(
  env: PostgresDataGatewayEnv,
  options: PostgresDataGatewayOptions & { readonly otpSecret: string; readonly maxAttempts?: number },
): CustomerOtpChallengePort {
  const lane = createPostgresRoleFreeTransactionLane<PgQueryExecutor>(env, options);
  const maxAttempts = options.maxAttempts ?? 5;
  return {
    issueCode(rawEmail) {
      const email = rawEmail.trim().toLowerCase();
      return lane.run(async (db) => {
        await db.query("LOCK TABLE public.customer_identity_challenges IN ROW EXCLUSIVE MODE");
        const clientRow = (await db.query(
          `SELECT id, email, principal_id FROM public.clients WHERE lower(btrim(email)) = $1 LIMIT 2`,
          [email],
        )).rows[0];
        if (!clientRow) return { deliverable: false };
        const clientId = String(clientRow.id);
        const erased = await db.query(
          `SELECT 1 FROM public.identity_privacy_erasures WHERE client_id = $1 OR ($2::uuid IS NOT NULL AND principal_id = $2::uuid) LIMIT 1`,
          [clientId, clientRow.principal_id ?? null],
        );
        if (erased.rows.length) return { deliverable: false };
        const stamp = (await db.query("SELECT clock_timestamp() AS at")).rows[0]!.at;
        const counts = (await db.query(
          `SELECT count(*) AS hour_count,
             count(*) FILTER (WHERE created_at > $2::timestamptz - interval '60 seconds') AS minute_count
           FROM public.customer_identity_challenges WHERE client_id = $1 AND created_at > $2::timestamptz - interval '1 hour'`,
          [clientId, stamp],
        )).rows[0]!;
        if (Number(counts.minute_count) >= 1 || Number(counts.hour_count) >= 5) return { deliverable: false };

        const code = generateSixDigitOtp();
        const salt = generateOtpSalt();
        const otpCodeHash = hashOtpCode(options.otpSecret, salt, code);
        const principalId = clientRow.principal_id ? String(clientRow.principal_id) : randomUUID();
        const inserted = (await db.query(
          `INSERT INTO public.customer_identity_challenges
             (client_id, principal_id, email_fingerprint, token_hash, otp_code_hash, otp_salt, max_attempts, created_at, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8::timestamptz + interval '10 minutes')
           RETURNING expires_at`,
          [clientId, principalId, emailFingerprint(email), randomTokenHash(), otpCodeHash, salt, maxAttempts, stamp],
        )).rows[0]!;
        return {
          deliverable: true,
          email: String(clientRow.email ?? email).trim().toLowerCase(),
          code,
          expiresAt: new Date(String(inserted.expires_at)).toISOString(),
        };
      });
    },
    async verifyCode(input) {
      const email = input.email.trim().toLowerCase();
      try {
        return await lane.run(async (db) => {
          await db.query("LOCK TABLE public.customer_identity_challenges IN ROW EXCLUSIVE MODE");
          const fp = emailFingerprint(email);
          const challenge = (await db.query(
            `SELECT c.* FROM public.customer_identity_challenges c
             WHERE c.email_fingerprint = $1 AND c.otp_code_hash IS NOT NULL AND c.otp_salt IS NOT NULL
               AND c.used_at IS NULL AND c.expires_at > clock_timestamp()
             ORDER BY c.created_at DESC, c.id DESC LIMIT 1 FOR UPDATE`,
            [fp],
          )).rows[0];
          if (!challenge) return { ok: false, reason: "invalid_or_expired" };
          const erased = await db.query(
            `SELECT 1 FROM public.identity_privacy_erasures
             WHERE client_id = $1 OR ($2::uuid IS NOT NULL AND principal_id = $2::uuid)
             LIMIT 1`,
            [challenge.client_id, challenge.principal_id ?? null],
          );
          if (erased.rows.length) return { ok: false, reason: "invalid_or_expired" };
          const attempts = Number(challenge.attempts ?? 0);
          const challengeMax = Number(challenge.max_attempts ?? maxAttempts);
          if (attempts >= challengeMax) {
            return { ok: false, reason: "locked", remainingAttempts: 0 };
          }
          const nextAttempts = attempts + 1;
          await db.query("UPDATE public.customer_identity_challenges SET attempts = $2 WHERE id = $1", [challenge.id, nextAttempts]);
          const matched = verifyOtpCode(
            options.otpSecret,
            String(challenge.otp_salt),
            input.code.trim(),
            String(challenge.otp_code_hash),
          );
          if (!matched) {
            const remaining = Math.max(0, challengeMax - nextAttempts);
            return { ok: false, reason: remaining === 0 ? "locked" : "invalid_or_expired", remainingAttempts: remaining };
          }
          const { rows } = await db.query(
            "SELECT public.customer_identity_challenge_redeem($1, clock_timestamp()) AS result",
            [String(challenge.token_hash ?? "")],
          );
          const result = rows[0]?.result;
          if (result === null || result === undefined) {
            return { ok: false, reason: "invalid_or_expired" };
          }
          if (!result || typeof result !== "object") {
            throw new Error("customer challenge redeem response invalid");
          }
          const value = result as Record<string, unknown>;
          if (typeof value.principalId !== "string" || typeof value.email !== "string") {
            throw new Error("customer challenge redeem response invalid");
          }
          return {
            ok: true,
            principalId: value.principalId,
            email: value.email.trim().toLowerCase(),
          };
        });
      } catch (error) {
        if (isCustomerIdentityPrincipalConflict(error)) {
          return { ok: false, reason: "invalid_or_expired" };
        }
        throw error;
      }
    },
    close: lane.close,
  };
}

/** PostgreSQL-backed salted HMAC-SHA256 6-digit OTP store for operators. */
export function createPostgresOperatorOtpStore(
  env: PostgresDataGatewayEnv,
  options: PostgresDataGatewayOptions & { readonly otpSecret: string; readonly maxAttempts?: number },
): OperatorOtpChallengePort {
  const lane = createPostgresRoleFreeTransactionLane<PgQueryExecutor>(env, options);
  const maxAttempts = options.maxAttempts ?? 5;
  return {
    issueCode(rawEmail) {
      const email = rawEmail.trim().toLowerCase();
      return lane.run(async (db) => {
        await db.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [`operator_invitation:${email}`]);
        const principal = (await db.query(
          "SELECT principal_id, email FROM public.platform_human_principals WHERE lower(btrim(email)) = $1 FOR UPDATE",
          [email],
        )).rows[0];
        if (!principal) return { deliverable: false };
        const id = String(principal.principal_id);
        if ((await db.query("SELECT 1 FROM public.platform_control_operators WHERE principal_id = $1", [id])).rows.length) {
          return { deliverable: false };
        }
        const member = (await db.query(
          "SELECT role, membership_state FROM public.platform_human_memberships WHERE principal_id = $1 FOR UPDATE",
          [id],
        )).rows[0];
        const pending = !member || member.membership_state !== "active"
          ? (await db.query(
            `SELECT role FROM public.identity_operator_invitations WHERE principal_id = $1
               AND email_key = $2 AND phase = 'invited' AND accepted_at IS NULL AND closed_at IS NULL
               AND expires_at > clock_timestamp() FOR UPDATE`,
            [id, email],
          )).rows[0]
          : null;
        const activeAllowed = member?.membership_state === "active" && allowedOperatorRole(member.role);
        const invitedAllowed = Boolean(pending && allowedOperatorRole(pending.role));
        if (!activeAllowed && !invitedAllowed) return { deliverable: false };

        const stamp = (await db.query("SELECT clock_timestamp() AS at")).rows[0]!.at;
        const counts = (await db.query(
          `SELECT count(*) AS hour_count,
             count(*) FILTER (WHERE created_at > $2::timestamptz - interval '60 seconds') AS minute_count
           FROM public.operator_identity_challenges WHERE principal_id = $1 AND created_at > $2::timestamptz - interval '1 hour'`,
          [id, stamp],
        )).rows[0]!;
        if (Number(counts.minute_count) >= 1 || Number(counts.hour_count) >= 5) return { deliverable: false };

        const code = generateSixDigitOtp();
        const salt = generateOtpSalt();
        const otpCodeHash = hashOtpCode(options.otpSecret, salt, code);
        const inserted = (await db.query(
          `INSERT INTO public.operator_identity_challenges
             (principal_id, email_fingerprint, token_hash, otp_code_hash, otp_salt, max_attempts, created_at, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $7::timestamptz + interval '10 minutes')
           RETURNING expires_at`,
          [id, emailFingerprint(email), randomTokenHash(), otpCodeHash, salt, maxAttempts, stamp],
        )).rows[0]!;
        return {
          deliverable: true,
          email: String(principal.email).trim().toLowerCase(),
          code,
          expiresAt: new Date(String(inserted.expires_at)).toISOString(),
        };
      });
    },
    verifyCode(input) {
      const email = input.email.trim().toLowerCase();
      return lane.run(async (db) => {
        await db.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [`operator_invitation:${email}`]);
        const principal = (await db.query(
          "SELECT principal_id, email FROM public.platform_human_principals WHERE lower(btrim(email)) = $1 FOR UPDATE",
          [email],
        )).rows[0];
        if (!principal) return { ok: false, reason: "invalid_or_expired" };
        const id = String(principal.principal_id);
        const challenge = (await db.query(
          `SELECT * FROM public.operator_identity_challenges
           WHERE principal_id = $1 AND email_fingerprint = $2
             AND otp_code_hash IS NOT NULL AND otp_salt IS NOT NULL
             AND used_at IS NULL AND expires_at > clock_timestamp()
           ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE`,
          [id, emailFingerprint(email)],
        )).rows[0];
        if (!challenge) return { ok: false, reason: "invalid_or_expired" };
        const attempts = Number(challenge.attempts ?? 0);
        const challengeMax = Number(challenge.max_attempts ?? maxAttempts);
        if (attempts >= challengeMax) {
          return { ok: false, reason: "locked", remainingAttempts: 0 };
        }
        const nextAttempts = attempts + 1;
        await db.query("UPDATE public.operator_identity_challenges SET attempts = $2 WHERE id = $1", [challenge.id, nextAttempts]);
        const matched = verifyOtpCode(
          options.otpSecret,
          String(challenge.otp_salt),
          input.code.trim(),
          String(challenge.otp_code_hash),
        );
        if (!matched) {
          const remaining = Math.max(0, challengeMax - nextAttempts);
          return { ok: false, reason: remaining === 0 ? "locked" : "invalid_or_expired", remainingAttempts: remaining };
        }
        const accepted = await acceptDirectOperatorInvitationInTransaction(db, id);
        if ((accepted.code !== "ACTIVATED" && accepted.code !== "ALREADY_ACTIVE") || !allowedOperatorRole(accepted.role)) {
          return { ok: false, reason: "invalid_or_expired" };
        }
        const consumed = (await db.query(
          `WITH stamp AS (SELECT clock_timestamp() AS at)
           UPDATE public.operator_identity_challenges SET used_at = stamp.at FROM stamp
           WHERE id = $1 AND used_at IS NULL AND expires_at > stamp.at RETURNING id`,
          [challenge.id],
        )).rows[0];
        if (!consumed) return { ok: false, reason: "invalid_or_expired" };
        return {
          ok: true,
          principalId: id,
          email: String(principal.email).trim().toLowerCase(),
          role: String(accepted.role),
        };
      });
    },
    close: lane.close,
  };
}
