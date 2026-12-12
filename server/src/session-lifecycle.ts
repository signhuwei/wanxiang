const exitCode = /^exit_code:-?\d+$/;

export function hostEndOutcome(reason: string | null) {
  if (reason === 'exited' || reason === 'exit_code:0') return 'completed';
  if (reason === 'crashed' || (reason && exitCode.test(reason))) return 'failed';
  return null;
}

export function sessionStatus(session: { ended_at: string | null; stop_requested_at: string | null;
  end_outcome: string | null; termination_unverified_seq: number | null }) {
  if (session.ended_at !== null) return session.end_outcome ?? 'ended';
  if (session.termination_unverified_seq !== null) return 'disconnect_pending_verification';
  if (session.stop_requested_at !== null) return 'stop_requested';
  return 'active';
}

// Keep the established coarse status for clients, with distinct terminal details alongside it.
export const sessionLifecycleSql = `CASE
  WHEN s.ended_at IS NOT NULL THEN 'ended'
  WHEN s.termination_unverified_seq IS NOT NULL THEN 'disconnect_pending_verification'
  WHEN s.stop_requested_at IS NOT NULL THEN 'stop_requested'
  ELSE 'active' END`;
