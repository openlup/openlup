---
kind: fix
audience: npm
---
The starter's storefront rendering test copies the files and directories in
`owned/`, except the client in `owned/client`. It follows links and skips a
dangling link, a pipe or a socket. Before, the store's test suite failed when a
file that the host loads, such as `owned/quote-shipping.ts`, imported an
installed recipe or another added file.
