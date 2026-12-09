import { test, expect } from 'bun:test'
import { deliveryStatusText, notApplicableText, conflictReasonText } from '../bus-status.js'

// W1 验收：固定 fixture 覆盖 csi-bus §5 阶段表全部条目

test('queued stage shows waiting for device', () => {
  expect(deliveryStatusText({ stage: 'queued' })).toBe('已受理，等待目标设备')
})

test('edge_received without uncertain shows waiting for session', () => {
  expect(deliveryStatusText({ stage: 'edge_received' })).toBe('已到设备，等待会话接收')
  expect(deliveryStatusText({ stage: 'edge_received', attempt_outcome: 'ok' })).toBe('已到设备，等待会话接收')
})

test('edge_received with uncertain shows pending verification', () => {
  expect(deliveryStatusText({ stage: 'edge_received', attempt_outcome: 'uncertain' }))
    .toBe('已到设备，原会话接收待核')
})

test('session_received shows received', () => {
  expect(deliveryStatusText({ stage: 'session_received' })).toBe('会话已接收')
})

test('failed stage shows not delivered with reason', () => {
  expect(deliveryStatusText({ stage: 'failed' })).toBe('未送达')
  expect(deliveryStatusText({ stage: 'failed', skip_reason: '设备离线' })).toBe('未送达（设备离线）')
  expect(deliveryStatusText({ stage: 'failed', uncertain_reason: '连接中断' })).toBe('未送达（连接中断）')
})

test('expired stage shows expired', () => {
  expect(deliveryStatusText({ stage: 'expired' })).toBe('已过期，未投送')
})

test('cancelled stage shows cancelled (only when Edge reports it)', () => {
  expect(deliveryStatusText({ stage: 'cancelled' })).toBe('已撤回')
})

test('skipped stage shows skipped with optional reason', () => {
  expect(deliveryStatusText({ stage: 'skipped' })).toBe('已跳过')
  expect(deliveryStatusText({ stage: 'skipped', skip_reason: '从未下发' })).toBe('已跳过（从未下发）')
})

test('cancel_requested flag overrides stage display', () => {
  // cancel_requested 不是终态，显示"等待宿主确认"
  expect(deliveryStatusText({ stage: 'queued', cancel_requested: true }))
    .toBe('已请求取消，等待宿主确认')
  expect(deliveryStatusText({ stage: 'edge_received', cancel_requested: true }))
    .toBe('已请求取消，等待宿主确认')
  expect(deliveryStatusText({ stage: 'session_received', cancel_requested: true }))
    .toBe('已请求取消，等待宿主确认')
})

test('unknown stage returns stage value or fallback', () => {
  expect(deliveryStatusText({ stage: 'unknown_stage' })).toBe('unknown_stage')
  expect(deliveryStatusText({})).toBe('未知状态')
})

// W4 验收：not_applicable 按 detail.reason 分流

test('not_applicable with host_unsupported shows agent limitation', () => {
  expect(notApplicableText('host_unsupported')).toBe('当前 Agent 不支持该操作')
  expect(notApplicableText('host_unsupported', { capability: 'instance.stop' }))
    .toBe('当前 Agent 不支持该操作（缺少 instance.stop）')
})

test('not_applicable with migration_restricted shows migration notice', () => {
  expect(notApplicableText('migration_restricted')).toBe('迁移期间暂不可用，升级后开放')
  expect(notApplicableText('migration_restricted', { phase: 'P2' }))
    .toBe('迁移期间暂不可用（P2），升级后开放')
})

test('conflict reasons map to specific messages', () => {
  expect(conflictReasonText('duplicate_content')).toBe('这次提交与上次内容不同，请重新发起')
  expect(conflictReasonText('stale_generation')).toBe('目标代次已变化，请刷新后重试')
  expect(conflictReasonText('stale_impact')).toBe('影响范围已变化，请重新预览')
  expect(conflictReasonText('already_decided')).toBe('已有决定')
  expect(conflictReasonText('unknown')).toBe('状态已变化，请刷新后重试')
})
