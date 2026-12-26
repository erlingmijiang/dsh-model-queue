/**
 * 本地 OpenAI-compatible mock 服务，供 dsh-model-queue 的 headless 端到端验收使用。
 *
 * 路径前缀决定行为：
 *   /fail/v1/...    HTTP 401（不可重试鉴权错误）
 *   /server/v1/...  HTTP 500（可重试 SERVER 错误）
 *   /rate/v1/...    HTTP 429（可重试限流错误，带 Retry-After: 1）
 *   /ok/v1/...      正常流式返回固定文本
 * GET /stats 返回各模式请求计数，GET /reset 清零。
 */
import http from 'node:http'

const port = Number(process.env.MOCK_PORT || 47821)
const host = '127.0.0.1'
const counts = {}

function bump(key) {
  counts[key] = (counts[key] || 0) + 1
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      try { resolve(text === '' ? {} : JSON.parse(text)) } catch { resolve({}) }
    })
  })
}

function errorBody(message, type) {
  return JSON.stringify({ error: { message, type } })
}

function sendSse(res, model, text) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })
  const id = `chatcmpl-mock-${Date.now()}`
  const created = Math.floor(Date.now() / 1000)
  const chunks = [
    { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] },
    { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] },
    { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 } },
  ]
  for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${host}:${port}`)
  if (url.pathname === '/stats') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(counts))
    return
  }
  if (url.pathname === '/reset') {
    for (const key of Object.keys(counts)) delete counts[key]
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end('{"ok":true}')
    return
  }
  const segments = url.pathname.split('/').filter(Boolean)
  const mode = segments[0] || 'unknown'
  const model = segments[2] || 'mock-model'
  bump(`${mode}:${req.method}`)
  if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) {
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
    res.end(errorBody('not found', 'invalid_request_error'))
    return
  }
  const body = await readBody(req)
  if (mode === 'fail') {
    res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' })
    res.end(errorBody('mock authentication failed: balance exhausted or invalid key', 'authentication_error'))
    return
  }
  if (mode === 'server') {
    res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
    res.end(errorBody('mock internal server error', 'server_error'))
    return
  }
  if (mode === 'rate') {
    res.writeHead(429, { 'content-type': 'application/json; charset=utf-8', 'retry-after': '1' })
    res.end(errorBody('mock rate limited', 'rate_limit_error'))
    return
  }
  if (mode === 'slow') {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 15000)
      const finish = () => { clearTimeout(timer); resolve() }
      req.on('close', finish)
      res.on('close', finish)
    })
    if (!res.destroyed && !res.writableEnded) sendSse(res, body.model || model, `MOCK_SLOW from ${body.model || model}`)
    return
  }
  if (mode !== 'ok') {
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
    res.end(errorBody(`unknown mock mode ${mode}`, 'invalid_request_error'))
    return
  }
  const text = `MOCK_OK from ${body.model || model}`
  if (body.stream === false) {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({
      id: `chatcmpl-mock-${Date.now()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: body.model || model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 },
    }))
    return
  }
  sendSse(res, body.model || model, text)
})

server.listen(port, host, () => {
  console.log(`mock-openai listening on http://${host}:${port}`)
})
