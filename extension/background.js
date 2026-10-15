/**
 * Select2AI Context Bridge - Background Service Worker
 * 本地 HTTP：Select2AI 起 http://localhost:9527/context 端点
 * extension 主动推送选区变化（POST text/plain 避免 CORS 预检）
 */

const SELECT2AI_URL = 'http://localhost:9527/context'
let lastContext = null

// 选区变化时推送给 Select2AI（不预检，直接 POST）
async function pushContext(ctx) {
  try {
    const res = await fetch(SELECT2AI_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' }, // 简单请求，不触发 CORS 预检
      body: JSON.stringify(ctx),
      signal: AbortSignal.timeout(2000)
    })
    if (res.ok) {
      lastContext = ctx
      console.log('[Select2AI] pushed context:', ctx.selectedText?.slice(0, 50))
    } else {
      console.warn('[Select2AI] push failed:', res.status)
    }
  } catch (e) {
    console.warn('[Select2AI] push error:', e.message)
  }
}

// content script 推送选区变化
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg.type === 'CONTEXT_UPDATE') {
    console.log('[Select2AI] bg received CONTEXT_UPDATE:', msg.data?.selectedText?.slice(0, 30))
    lastContext = msg.data
    pushContext(msg.data)
  }
})
