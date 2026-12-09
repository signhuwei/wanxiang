import { test, expect } from 'bun:test'
import { JSDOM } from 'jsdom'
import { renderResendButton, renderRetryButton, renderCommandActions } from '../run-actions.js'

// W3 验收：重发与重试按钮文案区分，不混为一谈

test('resend and retry are separate buttons with different labels', () => {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>')
  global.document = dom.window.document
  global.HTMLElement = dom.window.HTMLElement
  global.Node = dom.window.Node
  global.confirm = () => true

  const container = document.createElement('div')
  const command = { command_id: 'cmd_01', op_key: 'opk_01' }

  let resendCalled = false
  let retryCalled = false

  renderResendButton(container, command, async () => { resendCalled = true })
  renderRetryButton(container, command, async () => { retryCalled = true })

  const buttons = container.querySelectorAll('button')
  expect(buttons).toHaveLength(2)
  expect(buttons[0].textContent).toBe('重发')
  expect(buttons[1].textContent).toBe('重新跑一次')

  buttons[0].click()
  expect(resendCalled).toBe(true)
  expect(retryCalled).toBe(false)

  retryCalled = false
  buttons[1].click()
  expect(retryCalled).toBe(true)
})

test('resend uses original op_key', async () => {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>')
  global.document = dom.window.document
  global.HTMLElement = dom.window.HTMLElement
  global.confirm = () => true

  const container = document.createElement('div')
  const command = { command_id: 'cmd_01', op_key: 'opk_original' }

  let capturedOpKey = null
  renderResendButton(container, command, async (cmd_id, op_key) => {
    capturedOpKey = op_key
  })

  container.querySelector('button').click()
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(capturedOpKey).toBe('opk_original')
})

test('retry generates new op_key and passes retry_of', async () => {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>')
  global.document = dom.window.document
  global.HTMLElement = dom.window.HTMLElement
  global.confirm = () => true

  const container = document.createElement('div')
  const command = { command_id: 'cmd_01' }

  let capturedNewOpKey = null
  let capturedRetryOf = null
  renderRetryButton(container, command, async (new_op_key, retry_of) => {
    capturedNewOpKey = new_op_key
    capturedRetryOf = retry_of
  })

  container.querySelector('button').click()
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(capturedNewOpKey).toMatch(/^[a-f0-9]{32}$/)
  expect(capturedNewOpKey).not.toBe(command.op_key)
  expect(capturedRetryOf).toBe('cmd_01')
})

test('confirm dialogs have different messages', () => {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>')
  global.document = dom.window.document
  global.HTMLElement = dom.window.HTMLElement

  const confirms = []
  global.confirm = (msg) => { confirms.push(msg); return false }

  const container = document.createElement('div')
  const command = { command_id: 'cmd_01', op_key: 'opk_01' }

  renderResendButton(container, command, async () => {})
  renderRetryButton(container, command, async () => {})

  container.querySelectorAll('button')[0].click()
  container.querySelectorAll('button')[1].click()

  expect(confirms).toHaveLength(2)
  expect(confirms[0]).toContain('幂等键')
  expect(confirms[0]).toContain('首次结果')
  expect(confirms[1]).toContain('新的请求')
  expect(confirms[1]).toContain('费用')
})
