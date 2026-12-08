---
kind: feature
---

Added `quoteSessionFlow` to `@openlup/platform/lifecycle`, extended `storefrontAnchor` with pre-checkout quote and selection actions (`refresh_quote`, `sign_in`, `choose_purchase_mode`, `edit_selection`) and states (`quote_expired`, `quote_price_changed`, `quote_unavailable`, `quote_ready`, `consent_required`, `sign_in_required`, `selection_empty`, `selection_unsellable`, `mode_switch_conflict`), added the eight `quote_session` pre-checkout scenarios (`fixture_preview` tier) and `cart.*` fixture states to `@openlup/platform/storefront/testing`, updated `createFixtureBindings` for ordered non-payment outcomes and zero-create scenario arrangement, and documented unified quoting, selection, and configurator binding in the reader guide.

Migration: Existing `@openlup/platform/storefront` and `@openlup/platform/lifecycle` consumers require no changes. Stores using `storefrontAnchor` exhaustively should add labels for the new `action` and `state` members (`refresh_quote`, `sign_in`, `choose_purchase_mode`, `edit_selection` and the nine pre-checkout states), and fixture harnesses admitting `quote_session` scenarios should expose pre-checkout quote/selection fixture states on the store's owned cart and builder routes.
