import { unassigned, workspaceName } from '../observe-workspaces';
import type { Transaction } from '../store';

// A visible session grants its normal workspace summary. The link between two
// workspaces is separate collaboration metadata and requires both memberships.
export const visibleSubcaves = `FROM lntn_subcaves link
  JOIN cave_members parent ON parent.cave_id=link.parent_cave_id AND parent.user_id=? AND parent.status IN ('member','creator')
  JOIN cave_members child ON child.cave_id=link.cave_id AND child.user_id=parent.user_id AND child.status IN ('member','creator')`;

type Row = { id:string; device_id:string|null; display_name:string; session_count:number; child_count:number; last_active_at:string };

export function workspaceLevel(db: Pick<Transaction,'get'|'all'>, user:string, parent:string|null, groups:string,
  params:string[], limit:number, offset:number) {
  // Start from the same filtered session groups as the flat ledger. Carry each
  // group's activity up its authorized ancestors, including an otherwise empty
  // parent. Counts still describe direct sessions when the member opens a row.
  const cte = `WITH RECURSIVE direct AS (
      SELECT coalesce(workspace_id,'${unassigned}') AS id,session_count,last_active_at FROM (${groups})),
    edges AS (
      SELECT DISTINCT child_binding.workspace_id AS workspace_id, parent_binding.workspace_id AS parent_workspace_id
      ${visibleSubcaves}
      JOIN cave_workspace_bindings parent_binding ON parent_binding.cave_id=link.parent_cave_id AND parent_binding.user_id=parent.user_id
      JOIN cave_workspace_bindings child_binding ON child_binding.cave_id=link.cave_id AND child_binding.user_id=child.user_id),
    path(id,last_active_at) AS (
      SELECT id,last_active_at FROM direct UNION
      SELECT e.parent_workspace_id,p.last_active_at FROM path p JOIN edges e ON e.workspace_id=p.id),
    nodes AS (SELECT id,max(last_active_at) AS last_active_at FROM path GROUP BY id),
    level AS (SELECT n.*,e.parent_workspace_id FROM nodes n LEFT JOIN edges e ON e.workspace_id=n.id)`;
  const args = [...params,user,parent];
  const from = 'FROM level n WHERE n.parent_workspace_id IS ?';
  const total = db.get<{n:number}>(`${cte} SELECT count(*) AS n ${from}`,args)!.n;
  const rows = db.all<Row>(`${cte} SELECT n.id,n.last_active_at,w.device_id,
      CASE WHEN n.id='${unassigned}' THEN '未关联工作空间' ELSE ${workspaceName} END AS display_name,
      coalesce(d.session_count,0) AS session_count,
      (SELECT count(*) FROM level c WHERE c.parent_workspace_id=n.id) AS child_count
    FROM level n LEFT JOIN workspaces w ON w.id=n.id LEFT JOIN direct d ON d.id=n.id
    WHERE n.parent_workspace_id IS ? ORDER BY n.last_active_at DESC,n.id LIMIT ? OFFSET ?`,[...args,limit,offset]);
  return { total, items:rows.map(row=>({...row,actions:row.child_count ? ['read','read_child_workspaces'] : ['read']})) };
}
