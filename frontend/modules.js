/* The only module authority is the backend snapshot; no development fallback. */
(() => {
  'use strict';
  if (window.parent !== window && window.parent?.Modules) { window.Modules = window.parent.Modules; return; }
  const api = () => (window.__TAURI__ || window.parent?.__TAURI__);
  let snapshot = null, initial = null, failure = null;
  const subscribers = new Set();
  function accept(value) {
    if (!value || !Number.isSafeInteger(value.revision) || value.revision < 0 || !['core','pro'].includes(value.edition) || !Array.isArray(value.modules)) throw Error(window.I18n?.t('modules.errState')||'模块状态无效');
    if (snapshot && value.revision < snapshot.revision) return snapshot;
    const records = value.modules.map(row => {
      if (!row || typeof row.id !== 'string' || !row.id) throw Error(window.I18n?.t('modules.errCapability')||'能力状态无效');
      return Object.freeze({...row, available:row.available === true, entitled:row.entitled === true, enabled:row.enabled === true,
        active:row.active === true && row.available === true && row.entitled === true && row.enabled === true});
    });
    if (new Set(records.map(row => row.id)).size !== records.length) throw Error(window.I18n?.t('modules.errDuplicate')||'能力标识重复');
    snapshot = Object.freeze({...value, license:Object.freeze({...value.license}), modules:Object.freeze(records)});
    failure = null;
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
    if (!snapshot || failure) throw Error(window.I18n?.t('modules.errNotReady')||'能力状态尚未就绪，暂时无法执行');
    const missing = requirements(value).filter(id => !active(id));
    if (missing.length) throw Error(window.I18n?.t('modules.errMissing',{items:missing.join(window.I18n?.t('common.listSep')||'、')})||('所需能力不可用：'+missing.join('、')+'。历史仍可阅读。'));
    return value;
  }
  async function invoke(command, args) {
    await ready();
    window.Extensions?.call('modules.beforeInvoke',command,args,store);
    /* @pro-slot modules-pro-1 *//* @end-pro-slot modules-pro-1 */
    return api().core.invoke(command,args);
  }
  function subscribe(callback) { subscribers.add(callback); if(snapshot) callback(snapshot); return () => subscribers.delete(callback); }
  async function refresh() {
    await ready();
    try { return accept(await api().core.invoke('get_modules')); }
    catch (error) { failure = error; for (const callback of subscribers) callback(snapshot); throw error; }
  }
  /* @pro-slot modules-pro-2 *//* @end-pro-slot modules-pro-2 */
  const store = Object.freeze({ready,refresh,active,requirements,permits,require:requireValue,invoke,subscribe,
    /* @pro-slot modules-pro-3 *//* @end-pro-slot modules-pro-3 */
    get ids(){return Object.freeze(snapshot?.modules.map(row=>row.id) || []);},
    get snapshot(){return snapshot;}});
  window.Modules = store;
})();
