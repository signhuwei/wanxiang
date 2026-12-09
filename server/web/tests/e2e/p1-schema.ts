import assert from 'node:assert/strict'
import type { QueuedDatabase } from '../../../src/store'

// The Web branch and the joint branch are siblings. Read the frozen joint
// migrations until they land here, without copying their DDL into the fixture.
export async function installP1Schema(db: QueuedDatabase, migrations: string[]) {
  if ((db.get<{ user_version: number }>('PRAGMA user_version')?.user_version ?? 0) >= 54) return
  const root = new URL('../../../../', import.meta.url).pathname
  const scripts = migrations.map(name => {
    const result = Bun.spawnSync(['git', 'show', `929aefc:server/migrations/tenant/${name}.sql`], { cwd: root })
    assert.equal(result.exitCode, 0, result.stderr.toString())
    return result.stdout.toString()
  })
  await db.write(sql => {
    for (const script of scripts) {
      // These migrations contain only CREATE statements, without trigger bodies.
      for (const statement of script.replace(/^--.*$/gm, '').split(';')) {
        if (statement.trim()) sql.run(statement)
      }
    }
  })
}
