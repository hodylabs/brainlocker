/**
 * For a write no person asked for: skip a memory with a request waiting, because new text ends the request.
 * `alias` is the entries table as the statement names it.
 */
export const notWaitingSql = (alias: string) =>
  `NOT EXISTS (SELECT 1 FROM share_requests sr WHERE sr.entry_id = ${alias}.id AND sr.status = 'pending')`;
