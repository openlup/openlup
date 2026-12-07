/** @experimental Offline communications adapter conformance and scripted transport fake. */
export { runCommunicationsAdapterConformance } from "../adapterConformance.js";
export type {
  CommunicationsAdapterConformanceEvidence,
  CommunicationsAdapterConformanceSubject,
  CommunicationsConformanceOptions,
  CommunicationsQualification,
  CommunicationsQualificationLedgerEntry,
  EmailFaultCertificationHarness,
  EmailFullCertificationScenarios,
} from "../adapterConformance.js";
export { createInMemoryEmailTransport } from "../emailTransport.js";
export {
  createScriptedCommunicationsFake,
  ScriptedCommunicationsTransportError,
} from "../scriptedCommunicationsFake.js";
export type {
  RecordedCommunicationsFault,
  ScriptedCommunicationsFake,
  ScriptedCommunicationsOutcome,
} from "../scriptedCommunicationsFake.js";
export {
  runConsentPushPortConformance,
  runEcommerceEventsPortConformance,
  runSmsTransportConformance,
} from "../smsAndMarketingConformance.js";
export type {
  ConsentPushConformanceAdapter,
  ConsentPushConformanceEvidence,
  ConsentPushConformanceFixture,
  ConsentPushConformanceSubject,
  EcommerceEventsConformanceAdapter,
  EcommerceEventsConformanceEvidence,
  EcommerceEventsConformanceFixture,
  EcommerceEventsConformanceSubject,
  SmsTransportConformanceAdapter,
  SmsTransportConformanceEvidence,
  SmsTransportConformanceFixture,
  SmsTransportConformanceSubject,
} from "../smsAndMarketingConformance.js";
