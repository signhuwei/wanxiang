#!/usr/bin/env bun
// Read-only reconciliation report for tenant work_items and member_tasks.
import { Database } from 'bun:sqlite'

const usage = 'Usage: bun scripts/mirror-diff.ts --tenant <db-path> [--since <date-or-ISO-timestamp>]'
const statusMap = {
  draft: 'assigned', submitted: 'assigned', claimed: 'working', running: 'working',
  returned: 'submitted', accepted: 'accepted', cancelled: 'assigned', blocked: 'assigned',
} as const

type WorkItemRow = {
  id: string
  owner_id: string
  executor_kind: string
  executor_id: string | null
  title: string
  body: string
  status: string
  revision: number
  created_at: string
  updated_at: string
  cave_id: string | null
}
type LegacyRow = {
  id: string
  issuer_id: string
  assignee_id: string
  title: string
  description: string
  status: string
  revision: number
  delivery_version: number
  created_at: string
  updated_at: string
  cave_id: string | null
}
type Difference = {
  work_item_id: string
  member_task_id: string
  field: string
  expected: unknown
  actual: unknown
}

function parseArgs(args: string[]) {
  let tenant: string | undefined
  let since: string | undefined
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]
    const value = args[index + 1]
    if ((flag !== '--tenant' && flag !== '--since') || !value || value.startsWith('--')) {
      throw new Error(`Invalid arguments. ${usage}`)
    }
    if (flag === '--tenant') {
      if (tenant) throw new Error('Duplicate --tenant argument')
      tenant = value
    } else {
      if (since) throw new Error('Duplicate --since argument')
      if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)
        || !Number.isFinite(Date.parse(value))) {
        throw new Error('--since must be a valid YYYY-MM-DD date or ISO timestamp')
      }
      since = new Date(value).toISOString()
    }
    index++
  }
  if (!tenant) throw new Error(`Missing --tenant. ${usage}`)
  return { tenant, since }
}

function legacyIdFor(workItemId: string) {
  return workItemId.startsWith('wi_') ? 'task_' + workItemId.slice('wi_'.length) : workItemId
}

function workItemIdFor(legacyId: string) {
  return legacyId.startsWith('task_') ? 'wi_' + legacyId.slice('task_'.length) : legacyId
}

function compare(tenantPath: string, since: string | undefined) {
  const db = new Database(tenantPath, { readonly: true })
  try {
    const schemaVersion = db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version ?? 0
    if (schemaVersion < 41) throw new Error(`Tenant schema version ${schemaVersion} does not include work_items`)

    // Load only reconciliation fields. The CLI never migrates or writes to the tenant database.
    const workItems = db.query<WorkItemRow, []>(`SELECT id,owner_id,executor_kind,executor_id,title,body,status,revision,
      created_at,updated_at,cave_id FROM work_items`).all()
    const legacyRows = db.query<LegacyRow, []>(`SELECT id,issuer_id,assignee_id,title,description,status,revision,
      delivery_version,created_at,updated_at,cave_id FROM member_tasks`).all()
    const legacyById = new Map(legacyRows.map(row => [row.id, row]))
    const itemByLegacyId = new Map(workItems.map(item => [legacyIdFor(item.id), item]))
    const usedLegacyIds = new Set<string>()
    const differences: Difference[] = []
    let totalPairs = 0
    let consistentPairs = 0
    let excludedWorkItems = 0

    const inWindow = (value: string) => since === undefined || value >= since
    const addRowDifference = (workItemId: string, memberTaskId: string, actual: unknown) => {
      differences.push({ work_item_id: workItemId, member_task_id: memberTaskId,
        field: 'row', expected: 'both rows present', actual })
    }

    for (const item of workItems) {
      const legacyId = legacyIdFor(item.id)
      const legacy = legacyById.get(legacyId)
      const changed = inWindow(item.updated_at) || (legacy !== undefined && inWindow(legacy.updated_at))
      const canMirror = item.executor_kind === 'member' && item.executor_id !== null && item.executor_id !== item.owner_id
      if (!canMirror) {
        excludedWorkItems++
        if (legacy && changed) {
          usedLegacyIds.add(legacyId)
          totalPairs++
          addRowDifference(item.id, legacyId, {
            work_item_present: true, member_task_present: true, mirror_supported: false,
          })
        }
        continue
      }
      if (!changed) continue
      totalPairs++
      if (!legacy) {
        addRowDifference(item.id, legacyId, { work_item_present: true, member_task_present: false })
        continue
      }
      usedLegacyIds.add(legacyId)
      const deliveryVersion = db.query<{ version: number }, [string]>(
        'SELECT coalesce(max(version),0) AS version FROM work_item_deliveries WHERE work_item_id=?').get(item.id)?.version ?? 0
      const expected = {
        issuer_id: item.owner_id,
        assignee_id: item.executor_id,
        title: item.title,
        description: item.body,
        status: statusMap[item.status as keyof typeof statusMap],
        revision: item.revision,
        delivery_version: deliveryVersion,
        created_at: item.created_at,
        updated_at: item.updated_at,
        cave_id: item.cave_id,
      }
      const pairDiffs: Difference[] = []
      for (const field of Object.keys(expected) as (keyof typeof expected)[]) {
        if (expected[field] !== legacy[field]) pairDiffs.push({
          work_item_id: item.id, member_task_id: legacyId, field,
          expected: expected[field], actual: legacy[field],
        })
      }
      if (pairDiffs.length) differences.push(...pairDiffs)
      else consistentPairs++
    }

    for (const legacy of legacyRows) {
      if (usedLegacyIds.has(legacy.id) || !inWindow(legacy.updated_at)) continue
      const related = itemByLegacyId.get(legacy.id)
      // If the related item was eligible but fell outside the window, it should not be counted;
      // if it was excluded, the unexpected legacy row is still visible as a mismatch.
      if (related && related.executor_kind === 'member' && related.executor_id !== null
        && related.executor_id !== related.owner_id) continue
      totalPairs++
      addRowDifference(related?.id ?? workItemIdFor(legacy.id), legacy.id,
        { work_item_present: related !== undefined, member_task_present: true })
    }

    const inconsistentPairs = totalPairs - consistentPairs
    return {
      tenant: tenantPath,
      since: since ?? null,
      total_pairs: totalPairs,
      consistent_pairs: consistentPairs,
      inconsistent_pairs: inconsistentPairs,
      difference_count: differences.length,
      excluded_work_items: excludedWorkItems,
      differences,
    }
  } finally {
    db.close()
  }
}

async function main() {
  if (process.argv.length <= 2) {
    console.error(usage)
    process.exitCode = 2
    return
  }
  try {
    const { tenant, since } = parseArgs(process.argv.slice(2))
    const report = compare(tenant, since)
    console.log(JSON.stringify(report, null, 2))
    process.exitCode = report.inconsistent_pairs === 0 ? 0 : 1
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(JSON.stringify({ error: message }))
    process.exitCode = 2
  }
}

await main()
