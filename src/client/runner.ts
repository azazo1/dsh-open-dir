import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/types'

/** 仅声明本插件使用的服务方法, 数据类型仍取自官方 API, 不引入整套 UI 槽位声明. */
export interface NavigationServices {
  workspaces: { create(input: { path: string }): Promise<WorkspaceView> }
  uiWorkspace: { openWorkspace(id: WorkspaceId, beforeOpen?: () => void): Promise<void> }
}
export type ClientContext = Context & NavigationServices
import { API, errorMessage, isDelivery, type Ack, type Delivery, type Log, type OpenResult, type Target } from '../shared/protocol.ts'

export const inject = ['workspaces', 'uiWorkspace']

/** 通过宿主 API 复用工作区, 并检测 openWorkspace 被其他导航取消的情况. */
export async function navigate(ctx: NavigationServices, delivery: Delivery, signal: AbortSignal): Promise<OpenResult> {
  const check = () => {
    signal.throwIfAborted()
    if (Date.now() >= delivery.deadline) throw new Error('打开请求已过期')
  }
  try {
    check()
    const workspace = await ctx.workspaces.create({ path: delivery.path })
    check()
    let opened = false
    await ctx.uiWorkspace.openWorkspace(workspace.workspaceId, () => { check(); opened = true })
    if (!opened) throw new Error('工作区导航被其他操作取消')
    return { ok: true, workspaceId: workspace.workspaceId, path: workspace.path }
  } catch (error) { return { ok: false, error: errorMessage(error) } }
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve() }
    const timer = setTimeout(finish, ms)
    signal.addEventListener('abort', finish, { once: true })
  })
}

/** Web 与 Desktop 均通过宿主管理的同源路由领取, 不持有 CLI 凭据. */
async function claim(send: typeof fetch, target: Target, signal: AbortSignal): Promise<Delivery | null> {
  const response = await send(`${API}/next?target=${target}`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]), cache: 'no-store',
  })
  if (!response.ok) throw new Error(`领取请求失败: HTTP ${response.status}`)
  const value: unknown = await response.json()
  if (value === null) return null
  if (!isDelivery(value) || value.target !== target) throw new Error('Host 返回了不合法的打开请求')
  return value
}

/** 同一租约只重发确认, 不重新执行导航. */
async function acknowledge(send: typeof fetch, item: Delivery, result: OpenResult, signal: AbortSignal, log: Log): Promise<void> {
  const ack: Ack = { id: item.id, lease: item.lease, result }
  const body = JSON.stringify(ack)
  while (!signal.aborted) {
    const remaining = item.deadline - Date.now()
    if (remaining <= 0) break
    try {
      const response = await send(`${API}/ack`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
        signal: AbortSignal.any([signal, AbortSignal.timeout(Math.min(5000, remaining))]),
      })
      if (response.status === 409) break
      if (!response.ok) throw new Error(`发送确认失败: HTTP ${response.status}`)
      log.info('工作区打开结果已确认, request=%s, ok=%s', item.id, result.ok)
      return
    } catch (error) {
      if (signal.aborted) return
      log.warn('打开确认暂时未送达: %s', errorMessage(error))
      await pause(Math.min(500, Math.max(0, item.deadline - Date.now())), signal)
    }
  }
  if (!signal.aborted) log.warn('打开确认已经过期, request=%s', item.id)
}

/** 一次完成一条请求后再领取下一条, 避免同一窗口的导航相互取消. */
export async function runClient(ctx: NavigationServices, target: Target, signal: AbortSignal, log: Log, send: typeof fetch = fetch): Promise<void> {
  let backoff = 500
  while (!signal.aborted) {
    try {
      const item = await claim(send, target, signal)
      backoff = 500
      if (item === null) continue
      log.info('开始打开目录, request=%s, path=%s', item.id, item.path)
      const result = await navigate(ctx, item, signal)
      await acknowledge(send, item, result, signal, log)
    } catch (error) {
      if (signal.aborted) return
      log.warn('打开目录通道暂时不可用: %s', errorMessage(error))
      await pause(backoff, signal)
      backoff = Math.min(backoff * 2, 5000)
    }
  }
}
