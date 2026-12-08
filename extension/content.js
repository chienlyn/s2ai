/*
 * s2ai Context Bridge - content script.
 *
 * Captures the current page selection (including inside iframes and open
 * Shadow DOM trees) together with its enclosing text block and up to two
 * neighbouring blocks on each side, then hands the snapshot to the background
 * worker, which forwards it to the local desktop app.
 *
 * Output contract (validated by the app):
 *   { selectedText, contextText, url, title }
 *   - contextText contains the whitespace-normalised selectedText
 *   - contextText is at most 20,000 characters
 *   - order: enclosing block, preceding blocks, following blocks ("\n\n" separated)
 */
(() => {
  'use strict';
  if (window.__s2aiContextBridgeVersion === '0.2.1') return;
  window.__s2aiContextBridgeVersion = '0.2.1';

  const MAX_CONTEXT_CHARS = 20000;
  const NEIGHBOURS_PER_SIDE = 2;
  const DEBOUNCE_MS = 120;
  const BLOCK_SELECTOR = 'p, li, td, th, dt, dd, blockquote, pre, h1, h2, h3, h4, h5, h6, figcaption, [data-testid="tweetText"]';
  const REGION_SELECTOR = 'article, [role="article"], section, main, aside, nav, body';
  const NON_CONTENT_SELECTOR = 'script, style, noscript, template, textarea';
  const SENSITIVE_AUTOCOMPLETE = /(password|cc-number|cc-csc|cc-exp|one-time-code)/i;

  const squash = (value) => String(value ?? '').replace(/\u200b/g, '').replace(/\s+/g, ' ').trim();

  function isSensitiveContext(node) {
    if (!/^https?:$|^file:$/i.test(location.protocol)) return true;
    const active = document.activeElement;
    for (const el of [active, node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement]) {
      if (!el || typeof el.closest !== 'function') continue;
      const input = el.closest('input, textarea');
      if (!input) continue;
      if (input.type === 'password') return true;
      if (SENSITIVE_AUTOCOMPLETE.test(input.getAttribute('autocomplete') || '')) return true;
    }
    return false;
  }

  // Locate active selection, penetrating open Shadow DOM roots when present.
  function activeSelection() {
    let root = document;
    let host = document.activeElement;
    while (host && host.shadowRoot) {
      root = host.shadowRoot;
      host = root.activeElement;
    }
    if (root !== document && typeof root.getSelection === 'function') {
      const shadowSel = root.getSelection();
      if (shadowSel && squash(shadowSel.toString())) return shadowSel;
    }
    return window.getSelection();
  }

  // Walk parentElement across ShadowRoot boundaries.
  function parentOrHost(node) {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    const root = node.getRootNode?.();
    return root && root.host ? root.host : null;
  }

  // Text of an element without script/style/form-editor content.
  function visibleText(element) {
    if (!element) return '';
    if (!element.querySelector(NON_CONTENT_SELECTOR)) return squash(element.textContent);
    const copy = element.cloneNode(true);
    copy.querySelectorAll(NON_CONTENT_SELECTOR).forEach((node) => node.remove());
    return squash(copy.textContent);
  }

  // Nearest block (or semantic region) whose text contains the whole selection.
  function enclosingBlock(node, selected) {
    let element = node?.nodeType === Node.ELEMENT_NODE ? node : parentOrHost(node);
    while (element) {
      const candidate = element.closest?.(BLOCK_SELECTOR) || element.closest?.(REGION_SELECTOR);
      if (candidate) {
        if (visibleText(candidate).includes(selected)) return candidate;
        element = parentOrHost(candidate);
      } else {
        element = parentOrHost(element);
      }
    }
    return null;
  }

  // Sibling blocks in document order on one side of the given block.
  function neighbourBlocks(block, direction) {
    const found = [];
    let sibling = block;
    for (let step = 0; step < NEIGHBOURS_PER_SIDE; step++) {
      sibling = direction < 0 ? sibling?.previousElementSibling : sibling?.nextElementSibling;
      if (!sibling) break;
      if (sibling.matches(BLOCK_SELECTOR)) found.push(sibling);
    }
    return direction < 0 ? found.reverse() : found;
  }

  // Window of `limit` characters centred on the selection.
  function excerptAround(text, selected, limit) {
    if (text.length <= limit) return text;
    const at = Math.max(0, text.indexOf(selected));
    const start = Math.max(0, Math.min(at - Math.floor((limit - selected.length) / 2), text.length - limit));
    return text.slice(start, start + limit);
  }

  function pageTitle() {
    if (document.title) return document.title;
    try {
      if (window.top && window.top !== window && window.top.document?.title) {
        return window.top.document.title;
      }
    } catch (_) {
      // Cross-origin iframe; fall back to empty title.
    }
    return '';
  }

  function captureSnapshot() {
    const selection = activeSelection();
    const selected = squash(selection?.toString());
    if (!selected || selected.length > MAX_CONTEXT_CHARS || !selection?.rangeCount) return null;

    const anchor = selection.rangeCount === 1 ? selection.getRangeAt(0).commonAncestorContainer : document.body;
    if (isSensitiveContext(anchor)) return null;

    const block = enclosingBlock(anchor, selected);
    let contextText = selected;

    if (block) {
      const parts = [excerptAround(visibleText(block), selected, MAX_CONTEXT_CHARS)];
      let used = parts[0].length;
      for (const neighbour of [...neighbourBlocks(block, -1), ...neighbourBlocks(block, 1)]) {
        const text = visibleText(neighbour);
        if (!text || parts.includes(text) || used + 2 + text.length > MAX_CONTEXT_CHARS) continue;
        parts.push(text);
        used += 2 + text.length;
      }
      contextText = parts.join('\n\n');
    }
    if (!squash(contextText).includes(selected)) contextText = selected;

    return { selectedText: selected, contextText, url: location.href, title: pageTitle() };
  }

  let latest = null;
  let timer = 0;

  function publish() {
    timer = 0;
    latest = captureSnapshot();
    if (!latest) return;
    try {
      chrome.runtime.sendMessage({ type: 'CONTEXT_UPDATE', data: latest }).catch(() => {});
    } catch (_) {
      // Extension was reloaded or removed; the page keeps working without context.
    }
  }

  document.addEventListener('selectionchange', () => {
    clearTimeout(timer);
    timer = setTimeout(publish, DEBOUNCE_MS);
  });

  chrome.runtime.onMessage.addListener((message, _sender, reply) => {
    if (message?.type !== 'GET_CONTEXT') return false;
    reply(captureSnapshot() || latest);
    return false;
  });
})();
