import type { Database } from 'bun:sqlite';
import type { Transaction } from './store';
import { bindWorkspace, legacyDirectoryHash, workspacePayload } from './workspace-binding';

type Start = {
  session_id: string; device_id: string; user_id: string; kind: string;
  raw: string;
};

// Called inside the schema migration transaction. Stream lifecycle metadata in
// session order so memory usage is independent of the tenant's message history.
export function backfillWorkspaces(db: Database, sql: Transaction) {
  using starts = db.prepare<Start, []>(`SELECT e.session_id,e.device_id,s.user_id,e.kind,
      e.payload_json AS raw
    FROM session_events e JOIN agent_sessions s ON s.id=e.session_id AND s.device_id=e.device_id
    WHERE e.kind IN ('session_start','session_resume') AND s.content_purged_at IS NULL
      AND json_valid(e.payload_json)
    ORDER BY e.session_id,e.seq`);
  let current = '';
  let selected: {row: Start; payload: Record<string, unknown>; canonical: string; spelling: string | null} | undefined;
  let conflict = false;
  const flush = () => {
    if (selected && !conflict) {
      const {row,payload} = selected;
      bindWorkspace(sql,row.device_id,row.user_id,row.session_id,row.kind,payload,'backfill');
    }
  };
  for (const row of starts.iterate()) {
    if (row.session_id !== current) {
      flush();
      current = row.session_id;
      selected = undefined;
      conflict = false;
    }
    const parsed: unknown = JSON.parse(row.raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const payload = workspacePayload(row.kind, parsed as Record<string,unknown>);
    const explicit = Object.hasOwn(payload,'workspace');
    const spelling = row.kind === 'session_start' ? legacyDirectoryHash(payload) : null;
    const hint = payload.workspace as {root_hash:string} | null | undefined;
    const canonical = explicit ? hint?.root_hash : spelling;
    if (!canonical) continue;
    if (selected && selected.canonical !== canonical) {
      const previousExplicit = Object.hasOwn(selected.payload, 'workspace');
      const sameSpelling = previousExplicit !== explicit &&
        (previousExplicit ? selected.spelling === canonical : spelling === selected.canonical);
      if (!sameSpelling) conflict = true;
    }
    if (!selected || (explicit && !Object.hasOwn(selected.payload,'workspace'))) selected = {row,payload,canonical,spelling};
  }
  flush();
}
