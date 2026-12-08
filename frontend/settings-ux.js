/* Settings UX Enhancements for hupo-web (overlay-only)
 * - Sticky page headers with auto/manual save mode badges
 * - Sidebar quick-search (Ctrl+K) with bilingual keyword index + crisp SVG icons
 * - Non-blocking toast notification manager (window.HupoUX.toast)
 */
(() => {
  'use strict';

  // ── 1. Non-blocking Toast Manager ──
  let stackEl = null;
  function ensureToastStack() {
    if (stackEl && stackEl.isConnected) return stackEl;
    stackEl = document.createElement('div');
    stackEl.className = 'ux-toast-stack';
    stackEl.setAttribute('aria-live', 'polite');
    document.body.append(stackEl);
    return stackEl;
  }

  function toast(message, kind = 'info', durationMs = 3200) {
    if (!message) return;
    const stack = ensureToastStack();
    const item = document.createElement('div');
    item.className = `ux-toast ${kind}`;
    item.textContent = String(message);
    stack.append(item);
    const timer = setTimeout(() => {
      item.style.opacity = '0';
      item.style.transition = 'opacity 0.18s';
      setTimeout(() => item.remove(), 200);
    }, durationMs);
    item.onclick = () => { clearTimeout(timer); item.remove(); };
  }

  const PANEL_META = {
    ai: {
      title: 'AI 端点',
      desc: '',
      keywords: 'ai 端点 endpoint provider model apikey 模型 密钥 openai anthropic deepseek gemini',
    },
    mcp: {
      title: 'MCP 工具服务',
      desc: '',
      keywords: 'mcp server stdio tool 工具 检索 search perplexity exa',
    },
    actions: {
      title: '划词动作',
      desc: '',
      keywords: '划词 动作 action toolbar 翻译 总结 解释 提示词 prompt',
    },
    profiles: {
      title: '对话 Profiles',
      desc: '',
      keywords: 'profile 角色 预设 system prompt 场景 对话',
    },
    shortcuts: {
      title: '快捷键',
      desc: '',
      keywords: '快捷键 shortcut hotkey 键盘 全局',
    },
    general: {
      title: '通用与数据',
      desc: '',
      keywords: '通用 general language 语言 存储 storage 导入 导出 import export 划词',
    },
  };

  const quickstartProviders = [];

  window.HupoUX = {
    toast,
    registerPanels(extra) {
      Object.assign(PANEL_META, extra || {});
      injectPanelHeaders();
    },
    registerQuickstartCard(provider) {
      if (typeof provider === 'function') quickstartProviders.push(provider);
    },
    async collectQuickstartCards() {
      const out = [];
      for (const fn of quickstartProviders) {
        try {
          const item = await fn();
          if (item && item.title) out.push(item);
        } catch {}
      }
      return out;
    },
  };

  function injectPanelHeaders() {
    for (const [id, meta] of Object.entries(PANEL_META)) {
      const sec = document.getElementById(`panel-${id}`);
      if (!sec || sec.querySelector('.ux-panel-header')) continue;
      const hdr = document.createElement('header');
      hdr.className = 'ux-panel-header';
      hdr.innerHTML = `
        <div>
          <h2 class="ux-panel-title">${meta.title}</h2>
          ${meta.desc ? `<p class="ux-panel-desc">${meta.desc}</p>` : ''}
        </div>`;
      sec.prepend(hdr);
    }
  }

  function injectNavIconsAndSearch() {
    const nav = document.querySelector('nav.nav[role="tablist"]');
    if (!nav) return;

    // Icons are rendered via CSS ::after mask-image in pro-settings-theme.css
    // so I18n.bind / textContent updates on any tab button never erase them.

    // 2. Add sticky quick-search box at top of nav (once)
    if (nav.querySelector('.ux-nav-search-wrap')) return;
    const wrap = document.createElement('div');
    wrap.className = 'ux-nav-search-wrap';
    const inp = document.createElement('input');
    inp.type = 'search';
    inp.className = 'ux-nav-search';
    inp.placeholder = '搜索设置 (Ctrl+K)';
    inp.setAttribute('aria-label', '搜索设置分类');
    wrap.append(inp);
    nav.prepend(wrap);

    const applyFilter = () => {
      const q = inp.value.trim().toLowerCase();
      const buttons = [...nav.querySelectorAll('button[role="tab"]')];
      for (const btn of buttons) {
        const key = btn.id.replace(/^tab-/, '');
        const meta = PANEL_META[key];
        const hay = `${btn.textContent || ''} ${meta?.title || ''} ${meta?.desc || ''} ${meta?.keywords || ''}`.toLowerCase();
        const match = !q || hay.includes(q);
        btn.style.display = match ? '' : 'none';
      }
      // Hide empty group headers during search
      const children = [...nav.children];
      for (let i = 0; i < children.length; i++) {
        if (!children[i].classList.contains('cb-nav-group')) continue;
        let hasVisible = false;
        for (let j = i + 1; j < children.length; j++) {
          if (children[j].classList.contains('cb-nav-group')) break;
          if (children[j].matches('button[role="tab"]') && !children[j].hidden && children[j].style.display !== 'none') {
            hasVisible = true;
            break;
          }
        }
        children[i].style.display = hasVisible ? '' : 'none';
      }
    };

    inp.addEventListener('input', applyFilter);
    inp.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        inp.value = '';
        applyFilter();
        inp.blur();
      } else if (e.key === 'Enter') {
        const first = [...nav.querySelectorAll('button[role="tab"]')].find(
          b => !b.hidden && b.style.display !== 'none'
        );
        if (first) {
          first.click();
          inp.value = '';
          applyFilter();
          inp.blur();
        }
      }
    });

    document.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        inp.focus();
        inp.select();
      }
    });
  }

  function streamlineGeneralPanel() {
    const host = document.getElementById('general');
    if (!host || host.dataset.uxStreamlined === '1') return;
    host.dataset.uxStreamlined = '1';

    const byId = id => host.querySelector(`:scope > section.prov[data-id="${id}"]`);
    const lang = byId('language');
    const sel = byId('selection');
    const storage = byId('storage');
    const impCfg = byId('import-config');
    const impData = byId('import-data');

    for (const el of [lang, sel, storage, impCfg, impData]) {
      if (el) el.hidden = false;
    }

    // Order: core interaction (language, selection) -> storage -> collapsible migrations
    if (lang) host.append(lang);
    if (sel) host.append(sel);
    if (storage) host.append(storage);

    if (impCfg || impData) {
      const det = document.createElement('details');
      det.className = 'ux-adv ux-general-imports';
      const sum = document.createElement('summary');
      sum.textContent = '配置与历史迁移（导入旧版设置 / 历史数据）';
      const body = document.createElement('div');
      body.className = 'ux-general-imports-body';
      if (impCfg) body.append(impCfg);
      if (impData) body.append(impData);
      det.append(sum, body);
      host.append(det);
    }
  }

  function enableAutoGrowTextareas() {
    const grow = el => {
      if (!el || el.tagName !== 'TEXTAREA') return;
      el.style.height = 'auto';
      const h = Math.min(Math.max(el.scrollHeight + 4, 92), 460);
      el.style.height = `${h}px`;
    };
    const growAll = root => {
      if (!root) return;
      for (const ta of root.querySelectorAll('textarea')) grow(ta);
    };

    document.addEventListener('input', e => {
      if (e.target && e.target.tagName === 'TEXTAREA') grow(e.target);
    });

    // Re-fit when switching to actions/profiles or when cards are re-rendered
    for (const id of ['actions', 'profiles']) {
      const container = document.getElementById(id);
      if (!container) continue;
      const mo = new MutationObserver(() => requestAnimationFrame(() => growAll(container)));
      mo.observe(container, { childList: true, subtree: true });
    }
    for (const tid of ['tab-actions', 'tab-profiles']) {
      const btn = document.getElementById(tid);
      if (btn) btn.addEventListener('click', () => requestAnimationFrame(() => growAll(document.getElementById('content'))));
    }
    setTimeout(() => growAll(document.getElementById('content')), 150);
  }

  function reorganizeSettingsNav() {
    const nav = document.querySelector('nav.nav[role="tablist"]');
    if (!nav || nav.dataset.cbGrouped === '1') return;
    nav.dataset.cbGrouped = '1';

    const groups = [
      { title: '引擎与后端', ids: ['tab-ai', 'tab-custom-backends', 'tab-mcp'] },
      { title: '交互与场景', ids: ['tab-actions', 'tab-profiles', 'tab-shortcuts'] },
      { title: '扩展能力', ids: ['tab-obsidian', 'tab-screenshot', 'tab-cron', 'tab-groups', 'tab-bots'] },
      { title: '系统', ids: ['tab-general'] },
    ];

    const byId = new Map();
    for (const btn of [...nav.querySelectorAll('button[role="tab"]')]) {
      if (btn.id) byId.set(btn.id, btn);
    }

    const frag = document.createDocumentFragment();
    const placed = new Set();

    const quickstart = byId.get('tab-quickstart');
    if (quickstart) {
      frag.append(quickstart);
      placed.add('tab-quickstart');
    }

    for (const g of groups) {
      const items = g.ids.map(id => byId.get(id)).filter(Boolean);
      if (!items.length) continue;
      const hdr = document.createElement('div');
      hdr.className = 'cb-nav-group';
      hdr.setAttribute('aria-hidden', 'true');
      hdr.textContent = g.title;
      frag.append(hdr);
      for (const btn of items) {
        frag.append(btn);
        placed.add(btn.id);
      }
    }

    for (const [id, btn] of byId.entries()) {
      if (!placed.has(id)) frag.append(btn);
    }

    nav.append(frag);
  }

  function injectBackToChatButton() {
    let canGoBack = false;
    try {
      canGoBack = !!(window.parent && window.parent !== window && typeof window.parent.showChat === 'function');
    } catch {}
    if (!canGoBack) return;
    const nav = document.querySelector('nav.nav[role="tablist"]');
    if (!nav || nav.querySelector('.ux-back-chat')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ux-back-chat';
    btn.title = '返回聊天 (Esc)';
    btn.setAttribute('aria-label', '返回聊天');
    btn.innerHTML = '<span>← 返回聊天</span><kbd>Esc</kbd>';
    btn.onclick = () => { try { window.parent.showChat(); } catch {} };
    nav.prepend(btn);

    document.addEventListener('keydown', e => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const tag = (document.activeElement?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      try { window.parent.showChat(); } catch {}
    });

    // Right-click on blank (non-interactive, no text selection) area returns to chat.
    // Note: window-interactions.js calls preventDefault() on blank contextmenu earlier,
    // so we must NOT bail on e.defaultPrevented here.
    document.addEventListener('contextmenu', e => {
      const sel = window.getSelection?.()?.toString();
      if (sel && sel.trim()) return;
      if (e.target?.closest?.('input, textarea, select, button, a, label, summary, [contenteditable]')) return;
      e.preventDefault();
      try { window.parent.showChat(); } catch {}
    }, true);
  }

  function boot() {
    injectPanelHeaders();
    reorganizeSettingsNav();
    injectNavIconsAndSearch();
    injectBackToChatButton();
    streamlineGeneralPanel();
    enableAutoGrowTextareas();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
