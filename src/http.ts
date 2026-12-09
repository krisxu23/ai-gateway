import type { Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'

/** 读响应体的前 cap 字节；返回 null 表示超限（此时已取消该 body，不再继续拉上游流量）。
 *
 *  诊断与失败回放只需要前缀：整包读会把几十 MB 读进内存，而 Worker 的内存上限
 *  只有 128MB，每个 Key 各缓冲一份足以把 isolate 打爆。按声明长度预判不够
 *  （chunked 体没有 content-length），所以按实际读到的字节数卡。 */
export async function readCappedBytes(response: Response, cap: number): Promise<Uint8Array | null> {
  const reader = response.body?.getReader()
  if (!reader) return new Uint8Array()
  const parts: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > cap) {
        await reader.cancel().catch(() => {})
        return null
      }
      parts.push(value)
    }
  } catch {
    // 流中断：已读到的部分仍有诊断价值
  }
  const out = new Uint8Array(bytes)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

/** readCappedBytes 的文本版本（按整段字节解码，多字节字符跨块不会被截断） */
export async function readCappedText(response: Response, cap: number): Promise<string | null> {
  const bytes = await readCappedBytes(response, cap)
  return bytes === null ? null : new TextDecoder().decode(bytes)
}

function anthropicErrorType(status: number): string {
  if (status === 400 || status === 413) return 'invalid_request_error'
  if (status === 401) return 'authentication_error'
  if (status === 403 || status === 405) return 'permission_error'
  if (status === 404) return 'not_found_error'
  if (status === 429) return 'rate_limit_error'
  if (status === 503) return 'overloaded_error'
  return 'api_error'
}

function geminiErrorStatus(status: number): string {
  if (status === 400 || status === 413) return 'INVALID_ARGUMENT'
  if (status === 401) return 'UNAUTHENTICATED'
  if (status === 403 || status === 405) return 'PERMISSION_DENIED'
  if (status === 404) return 'NOT_FOUND'
  if (status === 429) return 'RESOURCE_EXHAUSTED'
  if (status === 503) return 'UNAVAILABLE'
  return 'INTERNAL'
}

/** 按客户端请求路径的协议形状返回前置路由/鉴权/404 错误响应。 */
export function protocolError(
  c: Context,
  status: number,
  message: string,
  openAIType = 'invalid_request_error',
  extraHeaders?: Record<string, string>
): Response {
  const p = c.req.path
  let payload: unknown
  if (p === '/v1/messages' || p === '/messages' || p.startsWith('/v1/messages/') || p.startsWith('/messages/')) {
    payload = { type: 'error', error: { type: anthropicErrorType(status), message } }
  } else if (
    p.startsWith('/v1beta/models/') ||
    (p.startsWith('/v1/models/') && (p.includes(':generateContent') || p.includes(':streamGenerateContent')))
  ) {
    payload = { error: { code: status, message, status: geminiErrorStatus(status) } }
  } else {
    payload = { error: { message, type: openAIType } }
  }
  return c.json(payload, status as ContentfulStatusCode, extraHeaders)
}

const MAX_CLIENT_RETRY_AFTER_SEC = 60
const FAR_HORIZON_RETRY_AFTER_MS = 5 * 60 * 1000

export function parseRetryAfterMsValue(raw: string | null | undefined): number | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.max(0, Math.round(Number(trimmed) * 1000))
  }
  const dateMs = Date.parse(trimmed)
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now())
  }
  return undefined
}

/** 限制暴露给客户端的 Retry-After（封顶 60s），长冷却 429 附加 X-Should-Retry: false。 */
export function applyClientRetryAfterCap(headers: Headers, status: number, rawHeader?: string | null): Headers {
  if (status !== 429) return headers
  const ms = parseRetryAfterMsValue(rawHeader ?? headers.get('retry-after'))
  if (ms === undefined || ms <= 0) return headers
  const next = new Headers(headers)
  if (ms > FAR_HORIZON_RETRY_AFTER_MS) {
    next.set('X-Should-Retry', 'false')
  }
  const sec = Math.min(MAX_CLIENT_RETRY_AFTER_SEC, Math.max(1, Math.ceil(ms / 1000)))
  next.set('Retry-After', String(sec))
  return next
}

function editDistance(a: string, b: string): number {
  const m = a.length
  const n = b.length
  const col = new Array<number>(m + 1)
  for (let i = 0; i <= m; i++) col[i] = i
  for (let j = 1; j <= n; j++) {
    col[0] = j
    let prev = j - 1
    for (let i = 1; i <= m; i++) {
      const cur = col[i]
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      col[i] = Math.min(col[i] + 1, col[i - 1] + 1, prev + cost)
      prev = cur
    }
  }
  return col[m]
}

export function closestIds(target: string, candidates: string[], limit = 3): string[] {
  const q = target.trim().toLowerCase()
  if (!q || candidates.length === 0 || limit <= 0) return []
  const hits: Array<{ id: string; dist: number }> = []
  for (const id of candidates) {
    const d = editDistance(q, id.toLowerCase())
    if (d <= 4) hits.push({ id, dist: d })
  }
  hits.sort((x, y) => (x.dist !== y.dist ? x.dist - y.dist : x.id.localeCompare(y.id)))
  const out: string[] = []
  const seen = new Set<string>()
  for (const h of hits) {
    if (seen.has(h.id)) continue
    seen.add(h.id)
    out.push(h.id)
    if (out.length >= limit) break
  }
  return out
}

export function stdBase64(s: string): string {
  if (!s) return s
  const urlSafe = /[-_]/.test(s)
  if (!urlSafe && s.length % 4 === 0) return s
  if (urlSafe && /[+/]/.test(s)) return s
  const std = s.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '')
  const rem = std.length % 4
  if (rem === 1) return s
  const padded = rem === 2 ? `${std}==` : rem === 3 ? `${std}=` : std
  if (!urlSafe && s.length < 8) return s
  try {
    atob(padded)
    return padded
  } catch {
    return s
  }
}

export function normalizeBase64DataUri(uri: string): string {
  if (!/^data:/i.test(uri)) return uri
  const comma = uri.indexOf(',')
  if (comma < 0) return uri
  const header = uri.slice(0, comma)
  if (!/;base64/i.test(header)) return uri
  const payload = uri.slice(comma + 1)
  const norm = stdBase64(payload)
  return norm === payload ? uri : `${header},${norm}`
}

/** 清理无名 tool_calls（及配对 tool 结果）与 URL-safe Base64 图片输入。 */
export function sanitizeRequestBody(body: Record<string, unknown>): Record<string, unknown> {
  if (Array.isArray(body.messages)) {
    const droppedIds = new Set<string>()
    const cleanedMsgs: unknown[] = []
    for (const raw of body.messages) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        cleanedMsgs.push(raw)
        continue
      }
      const msg = { ...(raw as Record<string, unknown>) }
      if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
        const keptCalls: unknown[] = []
        for (const tcRaw of msg.tool_calls) {
          const tc = tcRaw && typeof tcRaw === 'object' ? (tcRaw as Record<string, unknown>) : null
          const fn = tc?.function && typeof tc.function === 'object' ? (tc.function as Record<string, unknown>) : null
          const name = typeof fn?.name === 'string' ? fn.name.trim() : ''
          if (!name) {
            if (typeof tc?.id === 'string' && tc.id) droppedIds.add(tc.id)
            continue
          }
          keptCalls.push(tcRaw)
        }
        if (keptCalls.length !== msg.tool_calls.length) {
          if (keptCalls.length > 0) {
            msg.tool_calls = keptCalls
          } else {
            delete msg.tool_calls
            const emptyContent =
              msg.content === null ||
              msg.content === undefined ||
              (typeof msg.content === 'string' && msg.content === '') ||
              (Array.isArray(msg.content) && msg.content.length === 0)
            if (emptyContent) continue
          }
        }
      }
      if (msg.role === 'tool' && typeof msg.tool_call_id === 'string' && droppedIds.has(msg.tool_call_id)) {
        continue
      }
      if (Array.isArray(msg.content)) {
        msg.content = msg.content.map((part) => {
          if (!part || typeof part !== 'object' || Array.isArray(part)) return part
          const p = { ...(part as Record<string, unknown>) }
          if (p.type === 'image_url') {
            if (typeof p.image_url === 'string') {
              p.image_url = normalizeBase64DataUri(p.image_url)
            } else if (p.image_url && typeof p.image_url === 'object' && !Array.isArray(p.image_url)) {
              const iu = { ...(p.image_url as Record<string, unknown>) }
              if (typeof iu.url === 'string') iu.url = normalizeBase64DataUri(iu.url)
              p.image_url = iu
            }
          } else if (p.type === 'image' && p.source && typeof p.source === 'object' && !Array.isArray(p.source)) {
            const src = { ...(p.source as Record<string, unknown>) }
            if (src.type === 'base64' && typeof src.data === 'string') src.data = stdBase64(src.data)
            p.source = src
          } else if (p.type === 'input_image' && typeof p.image_url === 'string') {
            p.image_url = normalizeBase64DataUri(p.image_url)
          }
          return p
        })
      }
      cleanedMsgs.push(msg)
    }
    body = { ...body, messages: cleanedMsgs }
  }
  return body
}

/** 清理工具调用 JSON 参数中孤立的 \r 转义（保留 \r\n 与 \\r）。 */
export function dropLoneCrEscapes(s: string): string {
  if (!s.includes('\\r')) return s
  let out = ''
  for (let i = 0; i < s.length;) {
    if (s[i] !== '\\') {
      out += s[i]
      i += 1
      continue
    }
    if (i + 1 >= s.length) {
      out += '\\'
      break
    }
    const next = s[i + 1]
    if (next === '\\') {
      out += '\\\\'
      i += 2
      continue
    }
    if (next === 'r') {
      if (i + 3 < s.length && s[i + 2] === '\\' && s[i + 3] === 'n') {
        out += '\\r\\n'
        i += 4
        continue
      }
      i += 2
      continue
    }
    out += '\\' + next
    i += 2
  }
  return out
}
