---
kind: fix
audience: npm
---
An operator can now open the first parcel of a paid renewal order with
`createCommerceFulfillmentOrder`. Before, every renewal order was refused with
`order_mode_unproven`, because renewal orders record no order draft and their
charge already consumed their stock. The renewal operation now proves both. An
order without a draft and without a matching renewal operation is still refused.

Migration: Apply `20261219231825_renewal_order_first_parcel.sql`. It replaces one
function and changes no stored row.
