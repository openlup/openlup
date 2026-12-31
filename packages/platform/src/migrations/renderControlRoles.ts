// Fixed stock inventory shared by Render Managed PostgreSQL 16 admission.
export const renderControlRoles: readonly string[] = Object.freeze([
  "datadog", "postgres", "primaryuser", "render_conn", "render_mgmt",
]);
