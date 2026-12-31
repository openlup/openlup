- Import the `SubscriptionLifecycleMessagePolicy` type from `@openlup/platform/subscriptions/contracts` to configure message timing and attempt limits without importing host dependencies.

Migration: Existing hosts can keep using `NativeLifecycleMessagesOptions` from `@openlup/platform/subscriptions`. Its fields and defaults are unchanged.
