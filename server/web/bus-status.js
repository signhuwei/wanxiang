// 总线投递状态文案：csi-bus v0.2 §5 单一映射
// 按 stage + attempt_outcome + cancel_requested 确定显示文案

/**
 * @param {{
 *   stage: string,
 *   attempt_outcome?: string,
 *   cancel_requested?: boolean,
 *   skip_reason?: string,
 *   uncertain_reason?: string
 * }} delivery
 * @returns {string}
 */
export function deliveryStatusText(delivery) {
  const { stage, attempt_outcome, cancel_requested, skip_reason, uncertain_reason } = delivery

  // cancel_requested 是运行状态，优先显示
  if (cancel_requested) {
    return '已请求取消，等待宿主确认'
  }

  // 按阶段确定文案
  switch (stage) {
    case 'queued':
      return '已受理，等待目标设备'

    case 'edge_received':
      if (attempt_outcome === 'uncertain') {
        return '已到设备，原会话接收待核'
      }
      return '已到设备，等待会话接收'

    case 'session_received':
      return '会话已接收'

    case 'failed':
      if (skip_reason) return `未送达（${skip_reason}）`
      if (uncertain_reason) return `未送达（${uncertain_reason}）`
      return '未送达'

    case 'expired':
      return '已过期，未投送'

    case 'cancelled':
      return '已撤回'

    case 'skipped':
      if (skip_reason) return `已跳过（${skip_reason}）`
      return '已跳过'

    default:
      return stage || '未知状态'
  }
}

/**
 * 解析 not_applicable 错误的原因为可展示文案
 * @param {string} reason - detail.reason
 * @param {{capability?: string, phase?: string}} detail
 * @returns {string}
 */
export function notApplicableText(reason, detail = {}) {
  switch (reason) {
    case 'host_unsupported':
      return detail.capability
        ? `当前 Agent 不支持该操作（缺少 ${detail.capability}）`
        : '当前 Agent 不支持该操作'

    case 'migration_restricted':
      return detail.phase
        ? `迁移期间暂不可用（${detail.phase}），升级后开放`
        : '迁移期间暂不可用，升级后开放'

    default:
      return '当前不可用'
  }
}

/**
 * 解析 conflict 错误的 detail.reason 为可展示文案
 * @param {string} reason
 * @returns {string}
 */
export function conflictReasonText(reason) {
  switch (reason) {
    case 'duplicate_content':
      return '这次提交与上次内容不同，请重新发起'

    case 'stale_generation':
      return '目标代次已变化，请刷新后重试'

    case 'stale_impact':
      return '影响范围已变化，请重新预览'

    case 'target_mismatch':
      return '目标不匹配'

    case 'already_claimed':
      return '已被领取'

    case 'already_processed':
      return '已处理'

    case 'already_decided':
      return '已有决定'

    case 'idempotency_mismatch':
      return '幂等键与已保存请求不一致'

    case 'preview_stale':
      return '预览依据已过期，请重新计算'

    case 'revision_changed':
      return '修订已被他人更新'

    default:
      return '状态已变化，请刷新后重试'
  }
}
