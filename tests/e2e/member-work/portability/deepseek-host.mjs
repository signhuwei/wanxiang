// A Cordis observer in the original Desktop's disposable QA profile.
import { writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'

export const name = 'onex-dongtian-portability-check'
export const inject = ['sessionController', 'sessionSkillCatalog', 'workspaceRegistry', 'agentPresets', 'skills', 'tools']

export function apply(ctx, config) {
  const timer = setTimeout(async () => {
    const signal = AbortSignal.timeout(15000)
    try {
      const workspace = await ctx.workspaceRegistry.create(config.workspace)
      const {sessionId} = await ctx.sessionController.create({workspaceId:workspace.id}, signal)
      const catalog = await ctx.sessionSkillCatalog.list({sessionId}, signal)
      const scope = await ctx.agentPresets.acquireScope()
      let skill
      try {
        skill = await ctx.skills.get('onex-dongtian', {cwd:config.workspace, scope:scope.key, signal})
      } finally {
        await scope[Symbol.asyncDispose]()
      }
      const toolName = 'mcp__onexport__identify'
      let tool
      for (let attempt = 0; attempt < 25; attempt++) {
        tool = ctx.tools.schemas().find(schema => schema.name === toolName)
        if (tool || !config.enabled) break
        await new Promise(resolve => setTimeout(resolve, 200))
      }
      const result = tool && await ctx.tools.execute({
        name:toolName, callId:'onex-gui-readonly', arguments:{nonce:config.nonce}, signal,
      })
      const record = {
        listed:catalog.skills.some(entry => entry.name === 'onex-dongtian'),
        read:typeof skill?.content === 'string' &&
          createHash('sha256').update(skill.content.trim()).digest('hex') === config.bodyDigest,
        tool:tool?.name ?? null,
        matched:Boolean(result && !result.isError && JSON.stringify(result).includes('Darwin/arm64 '+config.nonce)),
      }
      writeFileSync(config.receipt, JSON.stringify(record), {mode:0o600})
    } catch (error) {
      writeFileSync(config.receipt, JSON.stringify({error:String(error.message).slice(0,300)}), {mode:0o600})
    }
  }, 4000)
  ctx.on('dispose', () => clearTimeout(timer))
}
