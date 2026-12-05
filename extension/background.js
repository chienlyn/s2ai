/**
 * s2ai Context Bridge - Background Service Worker
 * Pushes page selection context snapshots to the local s2ai bridge
 * over loopback IPv4 (127.0.0.1) using text/plain to avoid CORS preflight.
 */

const SELECT2AI_URL = 'http://127.0.0.1:9527/context'
const FALLBACK_URL = 'http://127.0.0.1:9528/context'
let lastContext = null

async function postTo(url, payload) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: payload,
    signal: AbortSignal.timeout(2000)
  })
  return res.ok
}

async function pushContext(ctx) {
  const payload = JSON.stringify(ctx)
  try {
    if (await postTo(SELECT2AI_URL, payload)) {
      lastContext = ctx
      return
    }
  } catch (_) {
    // Primary port unavailable; fall through to secondary loopback port.
  }
  if (FALLBACK_URL !== SELECT2AI_URL) {
    try {
      if (await postTo(FALLBACK_URL, payload)) {
        lastContext = ctx
      }
    } catch (_) {
      // Local desktop app is not running; stay silent.
    }
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'CONTEXT_UPDATE' && msg.data) {
    pushContext(msg.data)
  }
})
