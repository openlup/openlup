- The storefront proof registry now defines its own flow, capability and finding types. The browser entry remains independent of the registry.

Migration: Keep importing `Finding`, `StorefrontCapability` and `StorefrontFlowDescriptor` from `@openlup/platform/lifecycle`. The same imports work before and after the upgrade. The registry stays private.
