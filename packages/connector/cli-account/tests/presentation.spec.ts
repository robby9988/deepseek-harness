/** Shared CLI account presentation builders and standard section copy. */
import { describe, expect, it } from 'vitest'
import { createAccountPresenter, standardCopy } from '../src/presentation.ts'
import { accountText } from '../src/text.ts'

const dictionaries = {
  en: {
    'section.title': 'Demo account',
    'hint': 'Shared with terminal.',
    'activation.title': 'Connect Demo',
    'activation.body': 'Sign in to use Demo.',
    'action.connect': 'Connect',
    'action.cancel': 'Cancel',
    'action.open': 'Open page',
    'action.retry': 'Retry',
    'action.signOut': 'Sign out',
    'signOut.title': 'Sign out?',
    'signOut.body': 'Clears CLI sign-in.',
    'status.checking': 'Checking',
    'status.unavailable': 'Unavailable',
    'status.disconnected': 'Not connected',
    'status.connected': 'Connected',
    'badge.connecting': 'Connecting',
    'badge.unavailable': 'Unavailable',
    'badge.disconnected': 'Not connected',
    'badge.connected': 'Connected',
    'step.downloading': 'Downloading',
    'step.authorizing': 'Waiting for sign-in',
    'detail.missing': 'CLI not installed.',
    'detail.unavailable': 'Could not check.',
    'detail.disconnected': 'Sign in to begin.',
    'detail.connected': 'Signed in.',
    'detail.authorizing': 'Finish sign-in in browser.',
  },
  zh: {
    'section.title': '示例账号',
    'hint': '与终端共享。',
    'activation.title': '连接示例',
    'activation.body': '登录后可使用示例。',
    'action.connect': '连接',
    'action.cancel': '取消',
    'action.open': '打开页面',
    'action.retry': '重试',
    'action.signOut': '退出登录',
    'signOut.title': '退出登录？',
    'signOut.body': '将清除 CLI 登录态。',
    'status.checking': '正在检查',
    'status.unavailable': '不可用',
    'status.disconnected': '未连接',
    'status.connected': '已连接',
    'badge.connecting': '连接中',
    'badge.unavailable': '不可用',
    'badge.disconnected': '未连接',
    'badge.connected': '已连接',
    'step.downloading': '正在下载',
    'step.authorizing': '等待授权',
    'detail.missing': '未安装 CLI。',
    'detail.unavailable': '无法检查状态。',
    'detail.disconnected': '登录后开始使用。',
    'detail.connected': '已登录。',
    'detail.authorizing': '请在浏览器完成登录。',
  },
} as const

type Key = keyof typeof dictionaries.en
type Kind = 'check' | 'sign-in' | 'sign-out'

describe('CLI account presentation helpers', () => {
  const text = accountText<Key>(dictionaries)
  const ui = createAccountPresenter<Kind, Key>(text, 'check')

  it('builds standard section copy from conventional dictionary keys', () => {
    expect(standardCopy(text)).toEqual({
      title: { en: 'Demo account', zh: '示例账号' },
      hint: { en: 'Shared with terminal.', zh: '与终端共享。' },
      activation: {
        title: { en: 'Connect Demo', zh: '连接示例' },
        body: { en: 'Sign in to use Demo.', zh: '登录后可使用示例。' },
        connect: { en: 'Connect', zh: '连接' },
      },
    })
  })

  it('builds checking displays for idle unchecked and running download/check operations', () => {
    expect(ui.checking()).toEqual({
      phase: 'checking',
      status: text('status.checking'),
      buttons: [],
      notes: [],
    })
    expect(ui.checking({ phase: 'downloading', cancellable: true })).toEqual({
      phase: 'checking',
      status: text('step.downloading'),
      buttons: [{ label: text('action.cancel'), command: { kind: 'cancel' }, variant: 'ghost' }],
      notes: [],
    })
    expect(ui.checking({ phase: 'checking', cancellable: false })).toEqual({
      phase: 'checking',
      status: text('status.checking'),
      buttons: [],
      notes: [],
    })
  })

  it('builds connecting displays with optional open-link and cancel buttons', () => {
    expect(ui.connecting({
      status: text('step.authorizing'),
      cancellable: true,
      openLink: true,
      detail: text('detail.authorizing'),
    })).toEqual({
      phase: 'connecting',
      status: text('step.authorizing'),
      badge: text('badge.connecting'),
      buttons: [
        { label: text('action.open'), command: { kind: 'open' }, variant: 'primary' },
        { label: text('action.cancel'), command: { kind: 'cancel' }, variant: 'ghost' },
      ],
      detail: text('detail.authorizing'),
      notes: [],
    })
  })

  it('builds unavailable, disconnected, and connected displays with confirmation buttons', () => {
    const failure = { text: text('detail.unavailable') }
    expect(ui.unavailable({ missing: true, failure })).toEqual({
      phase: 'unavailable',
      status: text('status.unavailable'),
      badge: text('badge.unavailable'),
      buttons: [{ label: text('action.retry'), command: { kind: 'start', operation: 'check' } }],
      detail: text('detail.missing'),
      notes: [],
      failure,
    })

    const signIn = ui.start('sign-in')
    expect(ui.disconnected({ action: 'action.connect', command: signIn, detail: text('detail.disconnected') })).toEqual({
      phase: 'disconnected',
      status: text('status.disconnected'),
      badge: text('badge.disconnected'),
      buttons: [{ label: text('action.connect'), command: signIn, variant: 'primary' }],
      connect: signIn,
      detail: text('detail.disconnected'),
      notes: [],
    })

    const signOut = ui.confirmButton({
      label: 'action.signOut',
      command: ui.start('sign-out'),
      title: 'signOut.title',
      body: 'signOut.body',
    })
    expect(ui.connected({ detail: text('detail.connected'), buttons: [signOut] })).toEqual({
      phase: 'connected',
      status: text('status.connected'),
      badge: text('badge.connected'),
      buttons: [{
        label: text('action.signOut'),
        command: { kind: 'start', operation: 'sign-out' },
        confirm: {
          title: text('signOut.title'),
          body: text('signOut.body'),
          label: text('action.signOut'),
        },
      }],
      detail: text('detail.connected'),
      notes: [],
    })
  })
})
