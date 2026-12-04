import { requestBff, withBearerAuth } from "../../lib/bff/client.js";
import { nativeEvidenceSchema, type NativeEvidence } from "./nativeEvidenceContracts.js";
export function getNativeEvidence(accessToken:string,signal?:AbortSignal):Promise<NativeEvidence> {
 return requestBff("/api/bff/admin/communications/native-evidence",nativeEvidenceSchema,{...withBearerAuth(accessToken,{signal}),method:"GET"});
}
