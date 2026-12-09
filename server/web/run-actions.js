// W3: 区分"重发"与"重新跑一次"
// 按钮文案与确认提示都要区分，不允许一个按钮兼两件事

import { button, el } from './panel.js'
import { idempotencyKey } from './idempotency.js'

/**
 * 渲染"重发"按钮：同一 op_key，返回首次结果
 * @param {HTMLElement} host
 * @param {object} command - {command_id, op_key, ...}
 * @param {Function} onResend - async (command_id, op_key) => void
 */
export function renderResendButton(host, command, onResend) {
  const resend = button('重发', async () => {
    if (!confirm('重发将使用原始请求的幂等键，返回首次结果。是否继续？')) return
    resend.disabled = true
    try {
      await onResend(command.command_id, command.op_key)
    } finally {
      resend.disabled = false
    }
  })
  host.append(resend)
}

/**
 * 渲染"重新跑一次"按钮：新 op_key，可带 retry_of
 * @param {HTMLElement} host
 * @param {object} command - {command_id, ...}
 * @param {Function} onRetry - async (new_op_key, retry_of) => void
 */
export function renderRetryButton(host, command, onRetry) {
  const retry = button('重新跑一次', async () => {
    if (!confirm('重新跑一次将创建新的请求，可能产生新的费用。是否继续？')) return
    retry.disabled = true
    try {
      const newOpKey = idempotencyKey()
      await onRetry(newOpKey, command.command_id)
    } finally {
      retry.disabled = false
    }
  })
  host.append(retry)
}

/**
 * 根据命令状态决定显示哪些动作按钮
 * @param {HTMLElement} host
 * @param {object} command
 * @param {object} handlers - {onResend?, onRetry?}
 */
export function renderCommandActions(host, command, handlers) {
  const { actions = [] } = command

  // W3 验收：两个动作不能混，分别渲染
  if (actions.includes('resend') && handlers.onResend) {
    renderResendButton(host, command, handlers.onResend)
  }

  if (actions.includes('retry') && handlers.onRetry) {
    renderRetryButton(host, command, handlers.onRetry)
  }
}
