- Extend `openlup.brief/v1` with commercial profiles (`one_time_only`, `one_time_with_subscriptions`, `subscription_first`), per-SKU `oneTime` eligibility (JSON and CSV `one_time`), optional `offer.leadingMode`, optional `returns` (`days` and `reasons`), explicit `us_exclusive_test_table` tax mode paired with `providers.tax: "local-test-table"`, optional intended initial `operator.email`, and `openlup brief schema`, `openlup brief check`, and `openlup create --brief` CLI commands.

  Migration: `StoreBrief["tax"]["mode"]` now accepts `"us_exclusive_test_table"` in addition to `"not_calculated_test_only"`, and normalized briefs now include `offer` (`profile`, `leadingMode`, `permittedPurchaseModes`) and per-product `oneTime` / `permittedPurchaseModes`. Narrow `brief.tax.mode` if your code previously assumed only `"not_calculated_test_only"`:

  Before:
  ```ts
  const mode: "not_calculated_test_only" = brief.tax.mode;
  ```

  After:
  ```ts
  const mode: "not_calculated_test_only" | "us_exclusive_test_table" = brief.tax.mode;
  ```
