export function editDeadline(row: Record<string, unknown>) {
  const next = row.next_cycle_at;
  if (next == null) return null;
  const time = next instanceof Date ? next.getTime() : Date.parse(String(next));
  return new Date(time - Number(row.edit_window_hours) * 3_600_000).toISOString();
}

// Recheck after pricing. Completed receipts bypass this guard.
export function assertEditDeadline(row: Record<string, unknown>, now: string) {
  const cutoff = editDeadline(row);
  if (cutoff && Date.parse(cutoff) <= Date.parse(now)) throw new Error("subscription_edit_window_closed");
}
