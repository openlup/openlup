### Optional recipient subdivision on fulfillment dispatch contracts

`FulfillmentDispatchRequest.recipient` and the fulfillment conformance request
schema now accept an optional `subdivision?: string | null` field for state,
province, or region codes required by US and regional 3PL adapters. Native
delivery and parcel contact helpers pass `subdivision` through when provided
and omit it when unset so existing payloads remain unchanged.

Migration: No action required. Existing dispatch requests, SQL rows, and
adapters without `subdivision` continue to work identically.
