import { requestBff, withBearerAuth, type BffRequestOptions } from "@/lib/bff/client";
import {
  sendEmailResponseSchema,
  type SendEmailRequest,
  type SendEmailResponse,
} from "./contracts";

const PATH = "/api/bff/admin/communications/send-email";

export function sendAdminEmail(
  accessToken: string,
  request: SendEmailRequest,
  options: BffRequestOptions = {},
): Promise<SendEmailResponse> {
  return requestBff(PATH, sendEmailResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "POST",
    body: request,
  });
}
