---
kind: feature
audience: npm
---
The starter's `ownership.json` now records which provider seams its host calls
and which it refuses, under `providerSeams`. `openlup recipe plan`, `add` and
`doctor` read this record before they tell you where to connect a recipe.

Migration: The managed upgrade replaces `ownership.json`. If you changed that
file, keep your changes and add the new `providerSeams` entry.
