---
kind: fix
audience: npm
---
Harden `openlup jobs`: support colon-suffixed error lookup in `jobs explain`, cover all `BackgroundWorkPublishGateFinding` and missing composition/scheduler diagnostic codes, reject disallowed flags per subcommand with exit `64`, and catch evaluation errors in `jobs doctor` with structured `exitCode: 74` output.

Migration: None required.
