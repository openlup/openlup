---
kind: fix
audience: npm
---
An operator can now open the first parcel of a paid renewal order with
`createCommerceFulfillmentOrder`. Before, every renewal order was refused with
`order_mode_unproven`, because renewal orders record no order draft and their
charge already consumed their stock. The renewal operation now proves both. An
order without a draft and without a matching renewal operation is still refused.

The native commerce reads now show such a parcel. They take its SKU and title
from the catalogue, as the parcel itself does. Before, one parcel of a renewal
order made the whole parcel list fail with
`native_fulfillment_line_snapshot_unavailable`.

Migration: Apply `20261219231825_renewal_order_first_parcel.sql`. It replaces one
function and changes no stored row.
