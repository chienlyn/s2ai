/* The only module authority is the backend snapshot; no development fallback. */
(() => {
  'use strict';
  if (window.parent !== window && window.parent?.Modules) { window.Modules = window.parent.Modules; return; }
  const ids = Object.freeze(['mcp', 'local-agents', 'hermes', 'obsidian']);
  const api = () => (window.__TAURI__ || window.parent?.__TAURI__);
  let snapshot = null, initial = null, failure = null, expiryTimer = null;
  const subscribers = new Set();
  function accept(value) {
    if (!value || !Number.isSafeInteger(value.revision) || value.revision < 0 || !['core','pro'].includes(value.edition) || !Array.isArray(value.modules)) throw Error('模块状态无效');
    if (snapshot && value.revision < snapshot.revision) return snapshot;
    const records = ids.map(id => {
      const row = value.modules.find(row => row?.id === id);
      const isMcp = id === 'mcp';
      return Object.freeze({id, name:row?.name || id, available:isMcp || row?.available === true, entitled:isMcp || row?.entitled === true, enabled:isMcp ? row?.enabled !== false : row?.enabled === true,
        active:isMcp ? row?.enabled !== false : (row?.active === true && row.available === true && row.entitled === true && row.enabled === true && value.edition === 'pro'), reason:row?.reason});
    });
    snapshot = Object.freeze({revision:value.revision, edition:value.edition, development:value.development === true, license:Object.freeze({...value.license}), modules:Object.freeze(records)});
    failure = null;
    clearTimeout(expiryTimer);
    if(value.license?.expiresAt && value.license.state==='valid')expiryTimer=setTimeout(()=>{api().core.invoke('get_modules').then(accept).catch(error=>{failure=error;for(const callback of subscribers)callback(snapshot)})},Math.min(2147483647,Math.max(1,value.license.expiresAt*1000-Date.now()+1)));
    for (const callback of subscribers) { try { callback(snapshot); } catch (error) { console.error(error); } }
    return snapshot;
  }
  async function ready() {
    if (!initial) initial = (async () => {
      // Subscribe first: a settings change during get_modules cannot be lost.
      await api().event.listen('modules-changed', event => { try { accept(event.payload); } catch (error) { failure = error;for(const callback of subscribers)callback(snapshot); } });
      return accept(await api().core.invoke('get_modules'));
    })().catch(error => { failure = error; throw error; });
    return initial;
  }
  function active(id) { return !failure && snapshot?.modules.some(row => row.id === id && row.active) === true; }
  function requirements(value) {
    const result = new Set();
    function scan(item) {
      if (!item || typeof item !== 'object') return;
      if (item.pi || item.opencode || item.cli) result.add('local-agents');
      if (item.obsidianCapture != null) result.add('obsidian');
      if (item.botId || item.backend === 'hermes') result.add('hermes');
      if (item.profile) scan(item.profile);
    }
    scan(value);
    return [...result];
  }
  function permits(value) { return !!snapshot && !failure && requirements(value).every(active); }
  function requireValue(value) {
    if (!snapshot || failure) throw Error('模块状态尚未就绪，暂时无法执行');
    const missing = requirements(value).filter(id => !active(id));
    if (missing.length) throw Error('所需模块不可用：'+missing.join('、')+'。历史仍可阅读，请在模块管理中检查授权与开关。');
    return value;
  }
  async function invoke(command, args) {
    await ready();
    window.Extensions?.call('modules.beforeInvoke',command,args,store);
    /* @pro-slot modules-pro-1 *//* @end-pro-slot modules-pro-1 */
    return api().core.invoke(command,args);
  }
  function subscribe(callback) { subscribers.add(callback); if(snapshot) callback(snapshot); return () => subscribers.delete(callback); }
  async function refresh() { await ready(); return accept(await api().core.invoke('get_modules')); }
  /* @pro-slot modules-pro-2 *//* @end-pro-slot modules-pro-2 */
  const store = Object.freeze({ids,ready,refresh,active,requirements,permits,require:requireValue,invoke,subscribe,
    /* @pro-slot modules-pro-3 *//* @end-pro-slot modules-pro-3 */
    get setEnabled(){return window.Extensions?.call('modules.setEnabled');},
    get importLicense(){return window.Extensions?.call('modules.importLicense');},
    get snapshot(){return snapshot;}});
  window.Modules = store;
})();
