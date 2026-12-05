/* Offline UI localization only. Never translate model input, OCR text or persisted content. */
(() => {
  'use strict';
  const catalogs = new Map(), subscribers = new Set(), bindings = new WeakMap();
  let state = Object.freeze({requested:'system',effective:'en',systemLocale:''});
  let startup = null, revision = 0;
  const supported = value => value === 'zh-CN' ? 'zh-CN' : 'en';
  function resolve(value) {
    const parts = String(value || '').replaceAll('_','-').toLowerCase().split('-');
    if (parts[0] !== 'zh' || parts.slice(1).some(part=>['tw','hk','mo','hant'].includes(part))) return 'en';
    return parts.length === 1 || parts.slice(1).some(part=>['cn','sg','hans'].includes(part)) ? 'zh-CN' : 'en';
  }
  function register(namespace, messages) {
    if (!/^[a-z][a-z0-9-]*$/.test(namespace) || catalogs.has(namespace)) throw Error('Duplicate or invalid i18n namespace: '+namespace);
    const core = catalogs.get('core');
    if (namespace !== 'core' && core && Object.keys(core.en).some(key=>key.startsWith(namespace+'.'))) throw Error('Reserved public i18n namespace: '+namespace);
    if (!messages || !messages.en || !messages['zh-CN']) throw Error('Both UI catalogs are required');
    if(namespace === 'core' && Object.keys(messages.en).some(key=>catalogs.has(key.split('.')[0]))) throw Error('Public i18n namespace collision');
    const copy = {};
    for (const locale of ['en','zh-CN']) {
      copy[locale] = Object.freeze(Object.fromEntries(Object.entries(messages[locale]).map(([key,value]) => {
        if (typeof value !== 'string' || !key || ['__proto__','constructor','prototype'].includes(key)) throw Error('Invalid i18n entry');
        return [key,value];
      })));
    }
    catalogs.set(namespace,Object.freeze(copy));
  }
  function template(key) {
    const dot = key.indexOf('.'), explicit = catalogs.has(key.slice(0,dot));
    const catalog = catalogs.get(explicit ? key.slice(0,dot) : 'core'), id = explicit ? key.slice(dot+1) : key;
    return catalog?.[state.effective]?.[id] ?? catalog?.en?.[id];
  }
  function t(key, params = {}) {
    const value = template(String(key));
    if (value === undefined) return '['+key+']';
    // Single braces only: preserve literal prompt tokens such as {{text}}.
    return value.replace(/(?<!\{)\{([a-zA-Z][\w]*)\}(?!\})/g, (token,name) => Object.hasOwn(params,name) ? String(params[name]) : token);
  }
  const attributes = ['title','placeholder','aria-label','aria-description'];
  function translateElement(el) {
    if(el.closest?.('[data-i18n-skip]')) return;
    const params = bindings.get(el) || {};
    const key = el.getAttribute?.('data-i18n');
    if (key) el.textContent = t(key,params);
    for (const attr of attributes) {
      const id = el.getAttribute?.('data-i18n-'+attr);
      if (id) el.setAttribute(attr,t(id,params));
    }
  }
  function apply(root = window.document) {
    if (!root) return;
    translateElement(root);
    for (const el of root.querySelectorAll?.('[data-i18n],'+attributes.map(attr=>'[data-i18n-'+attr+']').join(',')) || []) translateElement(el);
    const doc = root.nodeType === 9 ? root : root.ownerDocument;
    if (doc?.documentElement) { doc.documentElement.lang = state.effective; doc.documentElement.dir = 'ltr'; }
  }
  function bind(el, key, params = {}, attribute) {
    bindings.set(el,{...params});
    el.setAttribute(attribute ? 'data-i18n-'+attribute : 'data-i18n',key);
    translateElement(el);
    return el;
  }
  function publish(next) {
    const changed = next.requested !== state.requested || next.effective !== state.effective || next.systemLocale !== state.systemLocale;
    state = Object.freeze(next);
    apply();
    if (changed) for (const fn of [...subscribers]) { try { fn(state); } catch (error) { console.error('UI locale subscriber failed',error); } }
    return state;
  }
  const api = () => window.__TAURI__ || (window.parent !== window ? window.parent?.__TAURI__ : null);
  async function refresh() {
    const token = ++revision, native = api();
    let next;
    if (native?.core?.invoke) {
      try {
        const result = await native.core.invoke('get_ui_locale');
        next = {requested:typeof result.requested === 'string' ? result.requested : 'system',effective:supported(result.effective),systemLocale:result.systemLocale || ''};
      } catch (_) {
        // Native mode must never independently choose a WebView's navigator language.
        next = {requested:'system',effective:'en',systemLocale:''};
      }
    } else {
      const systemLocale = window.navigator?.languages?.[0] || window.navigator?.language || 'en';
      next = {requested:'system',effective:resolve(systemLocale),systemLocale};
    }
    return token === revision ? publish(next) : state;
  }
  function ready() {
    if (!startup) startup = (async () => {
      if (api()?.event?.listen) await api().event.listen('config-changed',() => { refresh().catch(console.error); });
      return refresh();
    })().catch(error => { startup = null; throw error; });
    return startup;
  }
  function subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn); }
  function error(value, summary = 'common.error') {
    if (!value) return '';
    const code = typeof value === 'object' && value.code;
    if (code && template('errors.'+code) !== undefined) return t('errors.'+code,value.params || {});
    const detail = typeof value === 'string' ? value : value.message || value.error || value.type || String(value);
    return t(summary)+'\n'+t('common.details',{detail});
  }
  function progress(value) {
    if (!value) return t('status.processing');
    if (typeof value === 'object') {
      if (value.code && template('progress.'+value.code) !== undefined) return t('progress.'+value.code,value.params || {});
      if (value.phase && template('progress.'+value.phase) !== undefined) return t('progress.'+value.phase,value.params || {});
      return progress(value.stage || value.label);
    }
    // A closed set of application-owned legacy phases, never arbitrary/user text.
    const keys = {'准备中':'status.preparing','处理中':'status.processing','执行中':'status.running','停止中':'status.stopping','已完成':'status.completed','已停止':'status.stopped','失败':'status.failed','完成':'status.completed','未完成':'status.incomplete','生成中':'status.generating','就绪':'status.ready','正在请求':'status.requesting','调用中':'status.calling','状态更新':'status.updated'};
    return keys[value] ? t(keys[value]) : String(value);
  }
  const number = (value, options = {}) => new Intl.NumberFormat(state.effective,options).format(value);
  const date = (value, options = {}) => new Intl.DateTimeFormat(state.effective,options).format(new Date(value));
  Object.defineProperty(window,'I18n',{value:Object.freeze({ready,t,apply,subscribe,register,bind,refresh,error,progress,number,date,resolve,get locale(){return state.effective},get snapshot(){return state}}),writable:false,configurable:false});
  const start = () => { ready().then(()=>apply()).catch(console.error); };
  if (window.document?.readyState === 'loading') window.document.addEventListener('DOMContentLoaded',start,{once:true});
  else if (window.document) Promise.resolve().then(start);
})();
