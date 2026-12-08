/**
 * s2ai Context Bridge - Background Service Worker
 * Pushes page selection context snapshots to the local s2ai / hupo-web bridge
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
      return true
    }
  } catch (_) {
    // Primary port unavailable; fall through to secondary loopback port.
  }
  if (FALLBACK_URL !== SELECT2AI_URL) {
    try {
      if (await postTo(FALLBACK_URL, payload)) {
        lastContext = ctx
        return true
      }
    } catch (_) {
      // Local desktop app is not running; stay silent.
    }
  }
  return false
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'CONTEXT_UPDATE' && msg.data) {
    pushContext(msg.data)
      .then((ok) => sendResponse({ ok }))
      .catch(() => sendResponse({ ok: false }))
    return true
  }
  return false
})

async function injectOpenTabs() {
  if (!chrome.scripting?.executeScript) return
  try {
    const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] })
    for (const tab of tabs) {
      if (!tab.id) continue
      chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        files: ['content.js'],
      }).catch(() => {})
    }
  } catch (_) {}
}

chrome.runtime.onInstalled.addListener(() => { injectOpenTabs() })
chrome.runtime.onStartup.addListener(() => { injectOpenTabs() })
