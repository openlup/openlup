- Browser renderers can use the SEO head descriptor type without importing the marketing builder.

Migration: Existing `buildHeadDescriptor` and `HeadTag` imports from `@openlup/platform/marketing` keep working. This entry also exports the result type for declaration emit. After upgrading Platform, renderers can import `HeadDescriptor` as a type from the experimental `@openlup/platform/marketing/read-contracts` entry.
