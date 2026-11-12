// 版本号动态跟随（zen-free 同款）：UA 里的 OpenCode 版本从官方更新接口
// 刷新，只接受更新的合法版本号；失败/旧号/脏数据一律保留现值。
import { describe, it, expect } from 'vitest'
import { currentOpenCodeVersion, opencodeUserAgent, refreshOpenCodeVersion } from '../src/opencode'

function jsonFetcher(payload: unknown, ok = true): typeof fetch {
  return (async () => new Response(JSON.stringify(payload), { status: ok ? 200 : 500 })) as typeof fetch
}

describe('refreshOpenCodeVersion', () => {
  it('初始为写死兜底 2.2.5/cli', () => {
    expect(currentOpenCodeVersion()).toBe('2.2.5')
    expect(opencodeUserAgent()).toBe('opencode/latest/2.2.5/cli')
  })

  it('拉到更新的版本后 UA 跟随', async () => {
    await refreshOpenCodeVersion(jsonFetcher({ version: '2.3.1' }))
    expect(currentOpenCodeVersion()).toBe('2.3.1')
    expect(opencodeUserAgent()).toBe('opencode/latest/2.3.1/cli')
  })

  it('6 小时内不重复问（第二次调用不发请求）', async () => {
    let calls = 0
    const counting = (async () => {
      calls += 1
      return new Response(JSON.stringify({ version: '2.4.0' }), { status: 200 })
    }) as unknown as typeof fetch
    await refreshOpenCodeVersion(counting)
    expect(calls).toBe(0)
    expect(currentOpenCodeVersion()).toBe('2.3.1')
  })
})
