/* Window-local commands and useful context menus only; no background gestures. */
(() => {
  'use strict';
  const entries = [
    {command:'toggle-context',label:'shortcuts.context',defaultValue:''},
    {command:'toggle-execution',label:'shortcuts.execution',defaultValue:''},
    {command:'close-action',label:'shortcuts.closeAction',defaultValue:''},
    {command:'toggle-artifacts',label:'shortcuts.artifacts',defaultValue:'Control+Shift+B'},
    {command:'toggle-wide-reader',label:'shortcuts.wideReader',defaultValue:'Control+Shift+W'},
    {command:'toggle-focus-reader',label:'shortcuts.focusReader',defaultValue:'Alt+L'},
    {command:'toggle-sidebar',label:'shortcuts.sidebar',defaultValue:'Control+B'},
    {command:'new-session',label:'shortcuts.newSession',defaultValue:'Control+N'},
    {command:'search-history',label:'shortcuts.searchHistory',defaultValue:'Control+K'},
    {command:'global-search',label:'shortcuts.globalSearch',defaultValue:'Control+Shift+F'},
    {command:'open-settings',label:'shortcuts.settings',defaultValue:'Control+Comma'},
  ];
  function hotkey(config, entry) {
    const explicit=config?.shortcuts?.find(item => item.command === entry.command);
    if(explicit)return explicit.hotkey;
    // Existing explicit global bindings win over newly configurable local defaults.
    const configured=[config?.chatHotkey,config?.actionHotkey,...(config?.shortcuts||[]).map(item=>item.hotkey),config?.screenshot?.enabled&&config.screenshot.hotkey];
    return configured.some(value=>value && identity(value)===identity(entry.defaultValue))?'':entry.defaultValue;
  }
  function identity(value) {
    const aliases={commandorcontrol:'ctrl',cmdorctrl:'ctrl',control:'ctrl',option:'alt',super:'meta',command:'meta',cmd:'meta',win:'meta',spacebar:'space',esc:'escape',arrowup:'up',arrowdown:'down',arrowleft:'left',arrowright:'right'};
    return String(value||'').toLowerCase().split('+').map(part=>part.trim()).map(part=>aliases[part]||part.replace(/^key([a-z])$/,'$1').replace(/^digit([0-9])$/,'$1')).filter(Boolean).sort().join('+');
  }
  function matches(event, value) {
    const parts = String(value).toLowerCase().split('+').map(part => part.trim());
    const key = parts.pop();
    const ctrl = parts.some(p => ['ctrl','control','commandorcontrol','cmdorctrl'].includes(p));
    const alt = parts.some(p => ['alt','option'].includes(p));
    const meta = parts.some(p => ['meta','super','command','cmd','win'].includes(p));
    const names = {spacebar:'space',esc:'escape',up:'arrowup',down:'arrowdown',left:'arrowleft',right:'arrowright',',':'comma','.':'period'};
    const normalize = key => names[key] || key.replace(/^key([a-z])$/,'$1').replace(/^digit([0-9])$/,'$1');
    return !!key && !!event.ctrlKey === ctrl && !!event.altKey === alt && !!event.metaKey === meta &&
      !!event.shiftKey === parts.includes('shift') && normalize((event.code || event.key).toLowerCase()) === normalize(key);
  }
  window.WindowInteractions = {
    entries, hotkey,
    keydown(event, config, commands) {
      if (!config || event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat ||
          event.target.closest?.('#panel-shortcuts')) return;
      const entry = entries.find(entry => commands[entry.command] && matches(event, hotkey(config, entry)));
      if (!entry) return;
      event.preventDefault();
      commands[entry.command]();
    },
  };
  document.addEventListener('contextmenu', event => {
    if (event.defaultPrevented || event.target.closest?.('input, textarea, [contenteditable]:not([contenteditable="false"]), a[href], img') ||
        window.getSelection()?.toString()) return;
    // Message-specific menus run on their container before this bubbling listener.
    event.preventDefault();
  });
})();
