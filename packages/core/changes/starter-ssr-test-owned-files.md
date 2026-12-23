---
kind: fix
audience: npm
---
The starter's storefront rendering test copies every file in `owned/`, except the
client in `owned/client`. Before,
the store's test suite failed when a file that the host loads, such as
`owned/quote-shipping.ts`, imported an installed recipe or another added file.
