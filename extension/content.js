/**
 * Select2AI Context Bridge - Content Script
 * 复刻 read-frog buildContextSnapshot 逻辑：选区 → 段落上下文
 */

const PARAGRAPH_LIKE_TAGS = new Set([
  'P', 'LI', 'TD', 'TH', 'DT', 'DD', 'BLOCKQUOTE', 'PRE',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'FIGCAPTION'
])
const SEMANTIC_TAGS = new Set(['ARTICLE', 'ASIDE', 'BODY', 'MAIN', 'NAV', 'SECTION'])
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TITLE', 'TEXTAREA'])

function normalizeText(s) {
  return s?.replace(/\u200B/g, '').replace(/\s+/g, ' ').trim() ?? ''
}

function findParagraphOwner(node) {
  let current = node instanceof Element ? node : node?.parentElement
  let fallback = null

  while (current && current !== document.documentElement) {
    if (PARAGRAPH_LIKE_TAGS.has(current.tagName)) return current
    if (SEMANTIC_TAGS.has(current.tagName)) fallback ??= current
    current = current.parentElement
  }
  return fallback
}

function extractText(el) {
  const parts = []
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      const p = n.parentElement
      if (!p || SKIP_TAGS.has(p.tagName)) return NodeFilter.FILTER_REJECT
      const t = normalizeText(n.textContent)
      return t ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
    }
  })
  let node = walker.nextNode()
  while (node) {
    parts.push(normalizeText(node.textContent))
    node = walker.nextNode()
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

function getSiblingParagraphs(el) {
  const siblings = []
  let prev = el.previousElementSibling
  let count = 0
  while (prev && count < 2) {
    if (PARAGRAPH_LIKE_TAGS.has(prev.tagName)) siblings.unshift(prev)
    prev = prev.previousElementSibling
    count++
  }
  count = 0
  let next = el.nextElementSibling
  while (next && count < 2) {
    if (PARAGRAPH_LIKE_TAGS.has(next.tagName)) siblings.push(next)
    next = next.nextElementSibling
    count++
  }
  return siblings
}

function buildContext() {
  const sel = window.getSelection()
  const text = normalizeText(sel?.toString())
  if (!text) return null

  const paragraphs = []
  const seen = new Set()

  for (let i = 0; i < sel.rangeCount; i++) {
    const range = sel.getRangeAt(i)
    const container = range.commonAncestorContainer
    const owner = findParagraphOwner(container)
    if (!owner) continue

    const paraText = extractText(owner)
    if (paraText && !seen.has(paraText)) {
      seen.add(paraText)
      paragraphs.push(paraText)
    }

    // 前后段落
    for (const sib of getSiblingParagraphs(owner)) {
      const t = extractText(sib)
      if (t && !seen.has(t)) {
        seen.add(t)
        paragraphs.push(t)
      }
    }
  }

  return {
    selectedText: text,
    contextText: paragraphs.join('\n\n'),
    url: location.href,
    title: document.title
  }
}

// 选区变化时缓存上下文 + 推给 background（由 background 推给 Select2AI）
let cachedContext = null
document.addEventListener('selectionchange', () => {
  cachedContext = buildContext()
  if (cachedContext) {
    console.log('[Select2AI] sending CONTEXT_UPDATE:', cachedContext.selectedText?.slice(0, 30))
    chrome.runtime.sendMessage({ type: 'CONTEXT_UPDATE', data: cachedContext })
      .catch((e) => console.warn('[Select2AI] sendMessage failed:', e.message))
  }
})

// 响应 background 的 GET_CONTEXT 请求
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'GET_CONTEXT') {
    sendResponse(cachedContext || buildContext())
  }
  return true
})

console.log('[Select2AI] context bridge loaded')
