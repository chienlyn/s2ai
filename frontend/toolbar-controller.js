/* Shared controller: ordinary actions, selection, search, generations and window lifecycle. */
(() => {
  'use strict';
  function searchUrl(template, selectedText) {
    const url = template?.split('|').at(-1);
    if (!url) throw Error(window.I18n?.t('toolbar.searchMissing') || '未配置搜索 URL');
    return url.replaceAll('{{queryString}}', encodeURIComponent(selectedText.trim()));
  }
  function createToolbarController({modules = Modules, invoke = modules.invoke, document = window.document, screen = window.screen,
    listen = window.__TAURI__.event.listen, extensions = Extensions, onError = error => alert(window.I18n?.error(error) || '执行失败：'+error)} = {}) {
    let busy = false, generation = 0, sequence = 0, visible = true, config = null, started = false;
    let adapters = [];
    const observers = new Set();
    const state = () => Object.freeze({busy,generation,visible,config});
    const notify = () => { const snapshot = state(); for (const callback of observers) callback(snapshot); };
    const lifecycle = name => { for (const adapter of adapters) adapter[name]?.(api); notify(); };
    function updateBusy() {
      for (const button of document.getElementById('bar').children) if (button.className === 'action') button.disabled = busy;
      notify();
    }
    function setBusy(value) { busy = !!value; updateBusy(); }
    async function resize() {
      const width = [...document.getElementById('bar').children].filter(button => !button.hidden)
        .reduce((total, button) => total + Math.max(button.getBoundingClientRect().width, button.scrollWidth || 0) + 5, 10);
      let minWidth = 80, height = 48;
      for (const adapter of adapters) {
        const layout = adapter.layout?.(api);
        if (layout) { minWidth = Math.max(minWidth, layout.minWidth || 80); height = Math.max(height, layout.height || 48); }
      }
      await invoke('resize_toolbar', {width:Math.min(Math.max(80,screen.availWidth),Math.max(minWidth,width)),height});
    }
    async function render() {
      updateBusy();
      for (const adapter of adapters) adapter.render?.(api);
      await resize();
    }
    async function hide() {
      visible = false; lifecycle('onHide');
      void render().catch(console.error);
      await invoke('hide_toolbar');
    }
    async function doAction(action, snapshot = config) {
      try { await modules.ready(); modules.require(action); } catch (error) { onError(error); return; }
      if (busy) return;
      for (const adapter of adapters) if (adapter.blocked?.(action, api)) return;
      let prepared;
      try {
        for (const adapter of adapters) { const value = adapter.prepare?.(action, snapshot, api); if (value !== undefined) prepared = value; }
      } catch (error) { onError(error); return; }
      // Acquire before selection IPC. Captures may hand off ownership to their pending-state machine.
      setBusy(true);
      void render().catch(console.error);
      const submittedGeneration = generation;
      let handedOff = false;
      try {
        const selected = await invoke('get_selection');
        if (!selected?.text?.trim()) throw Error(window.I18n?.t('toolbar.selectionMissing') || '未检测到选区');
        for (const adapter of adapters) if (adapter.matches?.(action)) {
          handedOff = true;
          await adapter.intercept({action,selected,prepared,generation:submittedGeneration}, api);
          return;
        }
        if (action.searchEngine) await invoke('open_search', {url:searchUrl(action.searchEngine,selected.text)});
        else await invoke('run_action', {actionId:action.id,selectedText:selected.text});
        await hide();
      } catch (error) { if (handedOff) setBusy(false); onError(error); }
      finally { if (!handedOff) { setBusy(false); await render(); } }
    }
    async function refresh() {
      const version = ++sequence, next = await invoke('get_config');
      if (version !== sequence) return;
      config = next;
      const bar = document.getElementById('bar'); bar.replaceChildren();
      for (const action of (config.actionItems || []).filter(action => action.enabled && modules.permits(action))) {
        const button = document.createElement('button'); button.className = 'action'; button.dataset.id = action.id;
        button.dataset.kind = action.searchEngine ? 'search' : 'ai'; button.textContent = action.name || action.id; button.title = button.textContent;
        button.onclick = () => doAction(action);
        for (const adapter of adapters) adapter.decorateAction?.(button, action, api);
        bar.append(button);
      }
      for (const adapter of adapters) for (const button of adapter.extraButtons?.(config,api) || []) bar.append(button);
      const close = document.createElement('button'); close.className = 'close'; close.textContent = '✕'; close.title = '关闭';
      if (window.I18n) { I18n.bind(close,'common.close',{},'title');I18n.bind(close,'common.close',{},'aria-label'); }
      close.onclick = () => hide().catch(console.error); bar.append(close);
      await render();
    }
    async function reopen() { generation++; visible = true; lifecycle('onShow'); await refresh(); }
    function start() {
      if (started) return api;
      started = true;
      listen('toolbar-refresh', () => reopen().catch(console.error));
      listen('config-changed', () => refresh().catch(console.error));
      modules.subscribe(() => refresh().catch(console.error));
      // Relabel and resize only; do not advance generation or replace a pending capture.
      window.I18n?.subscribe(() => { render().catch(console.error); });
      refresh().catch(console.error);
      return api;
    }
    const api = Object.freeze({state,setBusy,resize,render,hide,doAction,refresh,reopen,start,
      adapterState(name) { return adapters.find(adapter => adapter.name === name)?.state?.(); },
      subscribe(callback) { observers.add(callback); callback(state()); return () => observers.delete(callback); }});
    adapters = extensions.mountToolbar(api);
    return api;
  }
  Object.defineProperty(window, 'ToolbarController', {value:Object.freeze({create:createToolbarController,searchUrl}),writable:false,configurable:false});
})();
