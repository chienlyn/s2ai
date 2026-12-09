/* Shared message-only actions. Load after markdown.js and the Tauri global. */
(() => {
  'use strict';
  function mount(options) {
    const o = options, root = o.root;
    if (!(root instanceof Element)) throw new TypeError('MessageActions requires a messages root');
    const invoke = Modules.invoke;
    let active = null, menu = null, menuOrigin = null, epoch = 0, gesture = null, menuOpenedAt = 0;
    const cards = new Map();
    const labels = new Map();
    const localized = (el,key,params={},attribute) => { I18n.bind(el,key,params,attribute); return el; };
    function status(c,value,round) {
      c.uiStatus={value,round};
      const label=I18n.progress(value);
      c.status.textContent=round?I18n.t('status.round',{round,label}):label;
    }
    I18n.subscribe(()=>{
      I18n.apply(root);
      for(const [c] of labels){if(!c.el.isConnected){labels.delete(c);continue;}if(c.uiStatus)status(c,c.uiStatus.value,c.uiStatus.round);if(c.uiError)c.error.textContent=I18n.error(c.uiError);}
    });
    const element = node => node instanceof Element ? node : node?.parentElement;
    const editable = node => !!element(node)?.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"])');
    function content(node) {
      const el = element(node);
      if (!el || editable(el) || el.closest('.ma-card,.ma-menu')) return null;
      const target = el.closest(o.contentSelector);
      return target && root.contains(target) ? target : null;
    }
    function selection(target) {
      const s = window.getSelection();
      return s && !s.isCollapsed && content(s.anchorNode) === target && content(s.focusNode) === target ? s.toString() : '';
    }
    function fingerprint() {
      const s = window.getSelection();
      return s ? [s.anchorNode, s.anchorOffset, s.focusNode, s.focusOffset, s.toString()] : [];
    }
    function changed(before) { const after = fingerprint(); return after.some((v, i) => v !== before[i]); }
    function node(tag, cls, text) {
      const el = document.createElement(tag); el.className = cls;
      if (text !== undefined) el.textContent = text;
      return el;
    }
    function closeMenu(focus = false) {
      menu?.remove(); menu = null;
      if (focus && menuOrigin?.isConnected) menuOrigin.focus({preventScroll:true});
      menuOrigin = null;
    }
    function actions() {
      const config = o.getConfig() || {};
      const profile = o.getProfile() || config.promptProfiles?.find(p => p.id === config.defaultProfileId);
      const ids = Array.isArray(config.messageActionIds) ? config.messageActionIds : (profile?.actionIds || []);
      return ids.map(id => config.actionItems?.find(a => a.id === id))
        .filter(a => a && a.enabled !== false && Modules.permits(a) && !a.searchEngine && a.type !== 'browser');
    }
    function backend(ctx) {
      return Extensions.backendLabel('message',ctx);
      /* @pro-slot message-actions-pro-1 *//* @end-pro-slot message-actions-pro-1 */
    }
    function card(name, ctx) {
      const el = localized(node('section','ma-card'),'message.task',{},'aria-label');
      const header = node('div','ma-head'), title = node('span','ma-title',name), engine = node('span','ma-backend',backend(ctx));
      const status = node('span','ma-status','准备中'); status.setAttribute('role','status');
      const stop = localized(node('button','ma-stop','■'),'message.stop',{},'title'); stop.type = 'button'; stop.disabled = true;localized(stop,'message.stop',{},'aria-label');
      const details = node('details','ma-records'), summary = localized(node('summary',''),'common.records'), log = node('ol','ma-log');
      details.append(summary,log);
      const result = node('div','ma-result'), error = node('div','ma-error'); result.setAttribute('data-i18n-skip','');error.hidden = true; error.setAttribute('role','alert');
      header.append(title,engine,status,stop); el.append(header,details,result,error); root.append(el);
      const c={el,title,engine,status,stop,log,result,error,text:'',id:null};labels.set(c,true);c.uiStatus={value:'准备中'};c.status.textContent=I18n.t('status.preparing');return c;
    }
    function record(c, name, status) {
      // Never include tool arguments, retrieval bodies, or arbitrary backend status payloads.
      const safeStatus = ['执行中','完成','失败','正在请求','调用中','准备中','已完成','已停止'].includes(status) ? status : '状态更新';
      c.log.append(node('li','',String(name || I18n.t('common.task')).replace(/[\u0000-\u001f\u007f]/g,'').slice(0,200) + ' · ' + I18n.progress(safeStatus)));
      while (c.log.children.length > 50) c.log.firstElementChild.remove();
    }
    function render(c, complete) {
      if (window.MarkdownView) window.MarkdownView.render(c.result,c.text,complete);
      else c.result.textContent = c.text;
    }
    function notifyBusy(value) { try { o.onBusyChange?.(value); } catch (_) { console.warn('MessageActions host callback failed'); } }
    function finish(task, error) {
      if (active !== task) return;
      const c = task.card;
      if (error !== undefined) {
        c.error.removeAttribute('data-i18n');
        c.text = ''; c.result.replaceChildren(); c.uiError=error||I18n.t('status.failed');c.error.textContent = I18n.error(c.uiError); c.error.hidden = false;
        const value = /已停止|已中止/.test(String(error)) ? '已停止' : '失败';
        status(c,value); record(c,I18n.t('common.task'),value);
      } else { render(c,true); status(c,'已完成'); record(c,I18n.t('common.task'),'已完成'); }
      c.stop.hidden = true; active = null; notifyBusy(false);
      try { o.onComplete?.(); } catch (_) { console.warn('MessageActions completion callback failed'); }
    }
    // Attach before any child request can be sent. A failed subscription fails the task, not silently hangs it.
    const ready = window.__TAURI__.event.listen('ai-event', ({payload}) => {
      const task = active;
      if (!task || payload?.requestId !== task.requestId || !task.sent) return;
      const ev = payload.event, c = task.card;
      if (!ev) return;
      if ((ev.type === 'text' || ev.type === 'replace') && typeof ev.text === 'string') {
        c.text = ev.type === 'replace' ? ev.text : c.text + ev.text; render(c,false);
      } else if (ev.type === 'tool') record(c,ev.name,ev.status);
      else if (ev.type === 'retrieval') record(c,I18n.t('message.retrieval'),ev.status);
      else if (ev.type === 'progress') { status(c,ev); }
      else if (ev.type === 'executionStatus' && Number(ev.sequence) > (task.sequence || 0)) {
        task.sequence = Number(ev.sequence);
        status(c,ev,ev.modelRound);
        record(c, c.status.textContent, '执行中');
      }
      else if (ev.type === 'error') finish(task,ev.error || '任务失败');
      else if (ev.type === 'done') finish(task);
    });
    // Avoid an unhandled rejection when no task is ever started.
    ready.catch(() => {});
    async function run(action, selectedText) {
      try {await Modules.ready();Modules.require(action);Modules.require(o.getConfig()?.actionItems?.find(a=>a.id===action.id));} catch(error) {o.onError?.(error);return;}
      // Recheck the current config too: an already-open menu can outlive a config refresh.
      const current = o.getConfig()?.actionItems?.find(a => a.id === action.id);
      const cap = current?.obsidianCapture ?? action.obsidianCapture;
      if (cap != null) {
        closeMenu();
        try {
          const cfg = o.getConfig() || {};
          const args = {
            actionId: action.id,
            selectedText,
            requestId: typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : ('ma-' + Date.now() + '-' + Math.random().toString(36).slice(2)),
          };
          if (cap.ai != null) {
            const providerId = cap.ai.providerId ?? cfg.defaultProviderId;
            const provider = cfg.aiProviders?.find(p => p.id === providerId);
            if (!provider) throw new Error(I18n.t('hupomnema.tbar.noProvider') || '未找到可用 AI 提供商');
            args.allowAi = true;
            args.aiTarget = { providerId: provider.id, baseUrl: provider.baseUrl, model: provider.model };
          }
          const receipt = await invoke('run_action', args);
          if (typeof window.__hupoShowToast === 'function') {
            const target = receipt?.relativePath ? ` → ${receipt.relativePath}` : '';
            window.__hupoShowToast(`${action.name || action.id} 已写入${target}`);
          }
        } catch (error) {
          try { o.onError?.(error); } catch (_) { console.warn('MessageActions error callback failed'); }
        }
        return;
      }
      if (active || !o.canRun()) return;
      ++epoch;
      // Chat-window actions dispatch to the action window; its responses never
      // render inline. The action window still runs its own tasks as cards.
      if (o.windowKind === 'chat') {
        closeMenu();
        try {
          await invoke('run_message_action', {sessionId:o.getSessionId(), profileId:o.getProfileId(), actionId:action.id, selectedText});
        } catch (error) {
          try { o.onError?.(error); } catch (_) { console.warn('MessageActions error callback failed'); }
        }
        return;
      }
      const sessionId = o.getSessionId(), profileId = o.getProfileId();
      const task = {requestId:crypto.randomUUID(),card:card(action.name || action.id),sent:false};
      active = task; notifyBusy(true); closeMenu();
      try {
        await ready;
        const prepared = await invoke('prepare_message_action',{sessionId,profileId,actionId:action.id,selectedText});
        Modules.require(prepared.actionContext);
        if (task.cancelled) { finish(task,'已停止'); return; }
        const c = task.card;
        c.title.textContent = prepared.actionContext?.actionName || prepared.name || action.name || action.id;
        c.engine.textContent = prepared.backendName || backend(prepared.actionContext);
        c.id = await invoke('new_session'); c.el.dataset.sessionId = c.id; cards.set(c.id,c);
        status(c,'执行中'); record(c,I18n.t('common.task'),'执行中'); task.sent = true;
        await invoke('chat_send',{sessionId:c.id,source:'action',actionContext:prepared.actionContext,message:prepared.message,requestId:task.requestId});
        if (active === task) { c.stop.disabled = false; if (task.cancelled) await stop(); }
      } catch (error) { finish(task,error); }
    }
    async function stop() {
      const task = active;
      if (!task) return;
      task.cancelled = true;
      if (!task.sent || task.card.stop.disabled) return;
      task.card.stop.disabled = true; status(task.card,'停止中');
      try { await invoke('stop_pi',{requestId:task.requestId}); }
      catch (_) {
        if (active === task) { task.card.stop.disabled = false; status(task.card,'执行中');localized(task.card.error,'message.stopFailed'); task.card.error.hidden = false; }
      }
      // Only the backend terminal event releases busy; cancellation acknowledgement is not completion.
    }
    root.addEventListener('click', event => {
      if (active && element(event.target)?.closest('.ma-stop') === active.card.stop) stop();
    });
    root.addEventListener('contextmenu', event => {
      const target = content(event.target);
      if (!target) {
        // Nested results must not bubble into the action window's blank-background close handler.
        if (element(event.target)?.closest('.ma-card') && !editable(event.target)) { event.preventDefault(); event.stopPropagation(); }
        return;
      }
      event.preventDefault(); event.stopPropagation(); closeMenu(); gesture = null;
      if (active || !o.canRun()) return;
      const list = actions(); if (!list.length) return;
      const text = selection(target) || String((o.windowKind === 'chat' ? target.closest('.m') : target).answerText ?? target.textContent ?? '');
      menuOrigin = document.activeElement;
      menu = localized(node('div','ma-menu'),'message.actions',{},'aria-label'); menu.setAttribute('role','menu'); menuOpenedAt = Date.now();
      for (const action of list) {
        const button = node('button','',action.name || action.id); button.type = 'button'; button.setAttribute('role','menuitem');
        button.addEventListener('click',() => { run(action,text); }); menu.append(button);
      }
      document.body.append(menu);
      const rect = menu.getBoundingClientRect();
      menu.style.left = Math.max(4,Math.min(event.clientX,innerWidth - rect.width - 4)) + 'px';
      menu.style.top = Math.max(4,Math.min(event.clientY,innerHeight - rect.height - 4)) + 'px';
      menu.firstElementChild.focus({preventScroll:true});
      menu.addEventListener('keydown', e => {
        if (!['ArrowDown','ArrowUp','Home','End','Escape','Tab'].includes(e.key)) return;
        if (e.key === 'Escape' || e.key === 'Tab') { if(e.key === 'Escape') e.preventDefault(); closeMenu(true); return; }
        e.preventDefault(); const items = [...menu.children], i = items.indexOf(document.activeElement);
        items[e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
      });
    });
    document.addEventListener('pointerdown', event => {
      if (menu && !menu.contains(event.target)) closeMenu();
      const target = content(event.target);
      gesture = event.isTrusted && event.button === 0 && target && !element(event.target)?.closest('button,a,summary')
        ? {target,before:fingerprint(),pointerId:event.pointerId} : null;
    },true);
    function copyGesture(g) {
      const config = o.getConfig() || {};
      if (!g || !config[o.windowKind === 'chat' ? 'autoCopyChatSelection' : 'autoCopyActionSelection'] || !changed(g.before)) return;
      const text = selection(g.target); if (!text) return;
      invoke('write_clipboard',{text}).catch(() => console.warn('Message selection copy failed'));
    }
    document.addEventListener('pointerup', event => {
      const g = gesture; gesture = null;
      if (event.isTrusted && g?.pointerId === event.pointerId && content(event.target) === g.target) copyGesture(g);
    });
    document.addEventListener('pointercancel',() => { gesture = null; });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') closeMenu(true);
      const target = content(event.target) || (!editable(event.target) && content(window.getSelection()?.anchorNode));
      const selecting = (event.shiftKey && /^(ArrowLeft|ArrowRight|ArrowUp|ArrowDown|Home|End|PageUp|PageDown)$/.test(event.key)) || (event.ctrlKey && !event.altKey && event.key.toLowerCase() === 'a');
      gesture = event.isTrusted && selecting && target ? {target,before:fingerprint(),key:event.key} : null;
    },true);
    document.addEventListener('keyup', event => {
      const g = gesture; gesture = null;
      const target = content(event.target) || (!editable(event.target) && content(window.getSelection()?.anchorNode));
      if (event.isTrusted && g?.key === event.key && target === g.target) copyGesture(g);
    });
    window.addEventListener('blur',() => { gesture = null; closeMenu(); });
    // Scroll/resize events dispatch asynchronously: an event started just before
    // the menu opened (scrollIntoView, momentum, viewport change) must not close it instantly.
    window.addEventListener('scroll',() => { if (Date.now() - menuOpenedAt > 250) closeMenu(); },true);
    window.addEventListener('resize',() => { if (Date.now() - menuOpenedAt > 250) closeMenu(); });
    Modules.subscribe(()=>closeMenu());
    return {
      get busy() { return active !== null; },
      stop,
      closeMenu,
      reset() {
        if (active) throw new Error('Cannot reset message actions while a task is running');
        ++epoch; closeMenu(); gesture = null; cards.clear();labels.clear(); root.querySelectorAll('.ma-card').forEach(el => el.remove());
      },
      async restore(parentSessionId) {
        if (active) throw new Error('Cannot restore message actions while a task is running');
        const version = ++epoch;
        const saved = await invoke('get_message_tasks',{sessionId:parentSessionId});
        if (version !== epoch || active) return;
        for (const s of saved || []) {
          if (cards.has(s.id)) continue;
          const ctx = s.actionContext, c = card(ctx?.actionName || s.title || I18n.t('message.defaultTitle'),ctx);
          c.id = s.id; c.el.dataset.sessionId = s.id; cards.set(s.id,c); c.stop.hidden = true;
          c.text = (s.messages || []).filter(m => m.role === 'assistant').map(m => m.content).join('\n\n');
          // Saved tasks do not persist transient execution records; do not invent success for an empty result.
          status(c,c.text?'已完成':'未完成'); render(c,true);
        }
      }
    };
  }
  window.MessageActions = Object.freeze({mount});
})();
