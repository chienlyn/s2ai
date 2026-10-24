/* Core-owned extension contract. Private registrations add capabilities, never replace core handlers. */
(() => {
  'use strict';
  const hooks = new Map(), backends = new Map(), actionKinds = new Map(), toolbars = new Map();
  const hookNames = new Set(['modules.beforeInvoke','modules.setEnabled','modules.importLicense','settings.actionBackend','settings.obsidian','settings.screenshot','settings.mcp','settings.connection','settings.bots','settings.actionEditor','chat.inBot','chat.pendingBlocksSend','chat.pendingShowsStop','chat.send','chat.stop']);
  function add(map, name, value) {
    if (typeof name !== 'string' || !name.trim() || map.has(name)) throw Error('Duplicate or invalid extension: '+name);
    map.set(name, value);
  }
  function registerHook(name, callback) {
    if (!hookNames.has(name) || typeof callback !== 'function') throw Error('Unknown extension hook: '+name);
    add(hooks, name, callback);
  }
  function call(name, ...args) { return hooks.get(name)?.(...args); }
  function registerBackend(name, descriptor) {
    if (!descriptor || typeof descriptor.matches !== 'function' || !descriptor.labels) throw Error('Invalid backend extension');
    add(backends, name, Object.freeze({...descriptor, labels:Object.freeze({...descriptor.labels})}));
  }
  function backendLabel(surface, context, details = {}) {
    if (!Modules.permits(context)) return surface === 'chat' ? '历史后端不可用（只读）' : '历史后端不可用';
    for (const backend of backends.values()) if (backend.matches(context)) {
      const label = backend.labels[surface]?.(context, details);
      if (label != null) return label;
    }
    if (surface === 'message') return 'API';
    if (surface === 'chat') return 'API · '+(details.apiModel || '未配置模型');
    return 'API · '+(details.config?.aiProviders?.find(provider => provider.id === details.config.defaultProviderId)?.name || '默认接口');
  }
  function cliAction(context) {
    if (!Modules.permits(context)) return false;
    return [...backends.values()].some(backend => backend.cli === true && backend.matches(context));
  }
  function registerActionKind(name, factory) {
    if (name === 'default' || typeof factory !== 'function') throw Error('Invalid action kind');
    add(actionKinds, name, factory);
  }
  function createAction(kind = 'default', uuid = () => crypto.randomUUID()) {
    const action = {id:'a-'+uuid(),name:'新动作',enabled:true,isBuiltIn:false,prompt:''};
    if (kind !== 'default') {
      const factory = actionKinds.get(kind);
      if (!factory) throw Error('Unknown action kind: '+kind);
      factory(action);
    }
    return action;
  }
  function registerToolbar(name, factory) {
    if (typeof factory !== 'function') throw Error('Invalid toolbar extension');
    add(toolbars, name, factory);
  }
  function mountToolbar(controller) { return [...toolbars.entries()].map(([name,factory]) => Object.freeze({...factory(controller),name})); }
  registerBackend('mcp-answer', {matches:context => !!context?.mcpAnswer,labels:{
    action:context => 'MCP 直接回答 · '+context.mcpAnswer.serverId+' / '+context.mcpAnswer.toolName,
    chat:context => 'MCP · '+context.mcpAnswer.serverId+' / '+context.mcpAnswer.toolName,
    message:context => context.backendName || 'MCP · '+context.mcpAnswer.serverId+' / '+context.mcpAnswer.toolName
  }});
  registerBackend('mcp-tools', {matches:context => !!context?.mcpServerIds?.length,labels:{
    action:(context,{item}) => 'MCP：'+(item?.mcpSummary || context.mcpServerIds.join('、'))+(context.retrieval ? ' · 先检索再回答' : ' · 按需调用')
  }});
  Object.defineProperty(window, 'Extensions', {value:Object.freeze({version:1,registerHook,call,registerBackend,backendLabel,cliAction,registerActionKind,createAction,registerToolbar,mountToolbar}),writable:false,configurable:false});
})();
