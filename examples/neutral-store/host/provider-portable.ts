/** Explicit server composition example. The starter does not select this factory.
 * The host owns provider construction, credentials, live-mode policy and route auth.
 * Use the starter's qualification command to verify a test account before composing a rail.
 * Its client confirms off-session requests and leaves interactive confirmation
 * to the browser. Empty search results never authorize another charge.
 */
export { composePortablePaymentRail as composeStripePortableRail } from './portable-rail-composition.ts';
