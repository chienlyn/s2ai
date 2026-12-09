const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const esbuild = require('esbuild');
const acorn = require('acorn');

const root = path.resolve(__dirname, '..');
const coreFiles = Object.freeze(['action.html','artifacts.css','artifacts.js','window-interactions.js','chat.html','extension-registry.js','i18n.js','i18n-messages.js','index.html','markdown.css','markdown.js','message-actions.css','message-actions.js','modules.js','settings.html','settings-theme.css','settings-ux.js','toolbar-controller.js','toolbar.html']);
const defaultOverlay = path.resolve(root, '..', 'hupomnema', 'frontend-overlay.json');
const hash = content => crypto.createHash('sha256').update(content).digest('hex');
// A slot is an append-only extension point. No edition may replace shared fallback code.
const slotPattern = /(?:\/\*|<!--) @pro-slot ([\w-]+) (?:\*\/|-->)([\s\S]*?)(?:\/\*|<!--) @end-pro-slot \1 (?:\*\/|-->)/g;
const mandatoryHandlers = ['refresh','doAction','send','stopPi','addAction','refreshConfig','refreshProfiles','updateControls','profileInfo','loadList','renderActions','renderProfiles','renderActionBackend','renderObsidian','renderScreenshot','renderMcp','refreshConnStatus','refreshBots','cliAction','inBot','botPendingBlocksSend','botPendingShowsStop'];
function parse(source) { return acorn.parse(source,{ecmaVersion:'latest',sourceType:'module',allowAwaitOutsideFunction:true}); }
function walk(node, visitor, parent = null) {
  if (!node || typeof node !== 'object') return;
  if (typeof node.type === 'string') visitor(node,parent);
  for (const [key,value] of Object.entries(node)) if (key !== 'start' && key !== 'end') {
    if (Array.isArray(value)) for (const child of value) walk(child,visitor,node);
    else if (value && typeof value === 'object') walk(value,visitor,node);
  }
}
function scripts(source, file) {
  if (file.endsWith('.js')) return [source];
  if (file.endsWith('.html')) return [...source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(match=>match[1]).filter(text=>text.trim());
  return [];
}
function sharedHandlers() {
  const handlers = new Set(mandatoryHandlers);
  for (const file of coreFiles) for (const script of scripts(fs.readFileSync(path.join(root,'frontend',file),'utf8').replace(slotPattern,(_,id,fallback)=>fallback),file)) {
    const tree=parse(script);
    const collect=body=>{for(const node of body)if(node.type==='FunctionDeclaration'&&node.id)handlers.add(node.id.name);};
    collect(tree.body);
  }
  return handlers;
}
function constant(node) {
  if (node?.type === 'Literal') return node.value;
  if (node?.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0].value.cooked;
  if (node?.type === 'BinaryExpression' && node.operator === '+') {
    const left=constant(node.left),right=constant(node.right);
    if (left !== undefined && right !== undefined) return left+right;
  }
}
function memberName(node) { return node?.type === 'MemberExpression' ? node.computed ? constant(node.property) : node.property.name : undefined; }
function bindingNames(node) {
  if (!node) return [];
  if (node.type === 'Identifier') return [node.name];
  if (node.type === 'RestElement') return bindingNames(node.argument);
  if (node.type === 'AssignmentPattern') return bindingNames(node.left);
  if (node.type === 'ArrayPattern') return node.elements.flatMap(bindingNames);
  if (node.type === 'ObjectPattern') return node.properties.flatMap(property=>bindingNames(property.value || property.argument));
  return [];
}
// This is an AST ownership gate for trusted extension code, not a JavaScript security sandbox.
// It protects core declarations, including computed properties, aliases and reflective writes.
function validatePrivateScript(source, handlers = sharedHandlers()) {
  const tree=parse(source), globals=new Set(['window','globalThis','self','parent','top']), methods=new Set(['assign','defineProperty','defineProperties','set']);
  const aliases=new Set(globals), constants=new Map();
  let changed=true;
  const value=node=>node?.type==='Identifier'&&constants.has(node.name)?constants.get(node.name):constant(node);
  const global=node=>node?.type==='Identifier'&&aliases.has(node.name) || node?.type==='MemberExpression'&&global(node.object)&&['window','parent','top','self','globalThis'].includes(memberName(node));
  const protectedObject=node=>node?.type==='Identifier'&&['Extensions','ToolbarController','Modules','toolbar','MessageActions','MarkdownView'].includes(node.name) || node?.type==='MemberExpression'&&(protectedObject(node.object)||global(node.object)&&['Extensions','ToolbarController','Modules','toolbar','MessageActions','MarkdownView'].includes(memberName(node)));
  while(changed) {
    changed=false;
    walk(tree,node=>{
      if(node.type==='VariableDeclarator'&&node.id.type==='Identifier') {
        if(global(node.init)&&!aliases.has(node.id.name)){aliases.add(node.id.name);changed=true;}
        const entry=value(node.init);if(entry!==undefined&&!constants.has(node.id.name)){constants.set(node.id.name,entry);changed=true;}
      }
    });
  }
  const parents=new WeakMap();walk(tree,(node,parent)=>{if(parent)parents.set(node,parent);});
  const insideFunction=node=>{for(let parent=parents.get(node);parent;parent=parents.get(parent))if(['FunctionDeclaration','FunctionExpression','ArrowFunctionExpression'].includes(parent.type))return true;return false;};
  const fail=name=>{throw Error('Private extension may not redefine or monkeypatch core handler: '+name);};
  const checkTarget=node=>{
    if(!node)return;
    if(node.type==='Identifier'&&handlers.has(node.name))fail(node.name);
    if(node.type==='MemberExpression') {
      const name=node.computed?value(node.property):node.property.name;
      if(handlers.has(name) || protectedObject(node.object) || global(node.object)&&(name===undefined||['Extensions','ToolbarController','Modules'].includes(name)))fail(name||'computed global');
    }
    if(['ArrayPattern','ObjectPattern','AssignmentPattern','RestElement'].includes(node.type))for(const name of bindingNames(node))if(handlers.has(name))fail(name);
  };
  walk(tree,(node,parent)=>{
    if(node.type==='FunctionDeclaration'&&node.id&&handlers.has(node.id.name))fail(node.id.name);
    if(node.type==='VariableDeclarator'&&!insideFunction(node))for(const name of bindingNames(node.id))if(handlers.has(name))fail(name);
    if(node.type==='AssignmentExpression')checkTarget(node.left);
    if(node.type==='UpdateExpression')checkTarget(node.argument);
    if(node.type==='UnaryExpression'&&node.operator==='delete')checkTarget(node.argument);
    if(node.type==='Identifier'&&['eval','Function'].includes(node.name))throw Error('Dynamic code is not an extension registration');
    if(node.type==='MemberExpression'&&['eval','Function'].includes(memberName(node)))throw Error('Dynamic code is not an extension registration');
    if(node.type==='CallExpression'&&node.callee.type==='MemberExpression'&&methods.has(memberName(node.callee))&&(global(node.arguments[0])||protectedObject(node.arguments[0]))) {
      if(protectedObject(node.arguments[0]))fail('shared object');
      const method=memberName(node.callee),argument=node.arguments[1];
      if(['defineProperty','set'].includes(method)) {
        const name=value(argument);if(name===undefined||handlers.has(name)||['Extensions','ToolbarController','Modules'].includes(name))fail(name||'reflective global');
      } else {
        for(const object of node.arguments.slice(1)) {
          if(object.type!=='ObjectExpression')fail('dynamic global assignment');
          for(const property of object.properties) {
            const name=property.computed?value(property.key):property.key?.name??property.key?.value;
            if(name===undefined||handlers.has(name)||['Extensions','ToolbarController','Modules'].includes(name))fail(name||'dynamic global property');
          }
        }
      }
    }
  });
}
function validateInjection(source, id, text, handlers) {
  if (!text.trim()) return;
  const marker=source.indexOf('@pro-slot '+id);
  const scriptStart=source.lastIndexOf('<script',marker),scriptEnd=source.lastIndexOf('</script>',marker);
  const htmlSource=/<(?:!doctype|html|script)\b/i.test(source);
  if (scriptStart>scriptEnd || !htmlSource) { validatePrivateScript(text,handlers); return; }
  for (const script of scripts(text,'injection.html')) validatePrivateScript(script,handlers);
  // UI attributes are executable too; never exempt a handler assignment just because it is HTML.
  for (const match of text.matchAll(/\bon\w+\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const body=(match[1]??match[2]).replace(/&quot;/g,'"').replace(/&#39;|&apos;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&');
    validatePrivateScript('(function privateEventHandler(event){\n'+body+'\n})',handlers);
  }
}
function renderSource(source, edition, slots = {}) {
  const used = new Set();
  const result = source.replace(slotPattern, (_, id, fallback) => {
    if (used.has(id)) throw Error('Duplicate frontend slot: '+id);
    used.add(id);
    if (fallback.trim()) throw Error('Nonempty shared frontend fallback is forbidden: '+id);
    if (edition === 'core') return '';
    if (!Object.hasOwn(slots,id) || typeof slots[id] !== 'string') throw Error('Missing private frontend slot: '+id);
    validateInjection(source,id,slots[id],new Set(mandatoryHandlers));
    return slots[id];
  });
  if (/@(?:end-)?pro-slot|#if pro|#else|#endif/.test(result)) throw Error('Unresolved frontend build marker');
  if (edition === 'pro') for (const id of Object.keys(slots)) if (!used.has(id)) throw Error('Unknown private frontend slot: '+id);
  return result;
}
function assertCoreAssets(assets) {
  const privateFragments = ['tab-modules','panel-modules','modules-summary','modules-list','module-license',
    'renderModules','importModuleLicense','reasonText','ProModules','import_module_license','set_module_enabled',
    'license-required','license-expired','license-invalid','签名许可证','导入许可证',
    'start_screenshot','screenshot_save','bot_send','create_bot','list_opencode_mcp','save_to_obsidian'];
  for (const [file,source] of assets) {
    if (/^pro-|^screenshot\.html$/.test(file)) throw Error('Private frontend asset in Core: '+file);
    for (const match of source.matchAll(/\b(?:src|href)\s*=\s*(["'])(.*?)\1/gi)) {
      const resource = match[2].split(/[?#]/,1)[0].split(/[\\/]/).pop();
      if (/^pro-|^screenshot\.html$/i.test(resource)) throw Error('Private frontend resource reference in Core: '+file+' / '+match[2]);
    }
    for (const fragment of privateFragments) if (source.includes(fragment)) throw Error('Private frontend fragment in Core: '+file+' / '+fragment);
  }
}
function build(options = {}) {
  const edition = options.edition || process.env.CORE_PRO_EDITION || 'core';
  if (!['core','pro'].includes(edition)) throw Error('CORE_PRO_EDITION must be core or pro');
  const productName = edition === 'pro' ? 'Hupomnema' : 's2ai';
  const output = path.resolve(options.output || path.join(root,'dist'));
  if (output === root || output === path.join(root,'frontend')) throw Error('Unsafe frontend output path');
  let overlay = null, overlayDirectory = null;
  const handlers=sharedHandlers();
  if (edition === 'pro') {
    const overlayPath = path.resolve(options.overlayPath || process.env.CORE_PRO_FRONTEND_OVERLAY || defaultOverlay);
    overlayDirectory = path.dirname(overlayPath);
    overlay = JSON.parse(fs.readFileSync(overlayPath,'utf8'));
    if (overlay.schemaVersion !== 1 || !overlay.files || !Array.isArray(overlay.extraFiles)) throw Error('Invalid private frontend overlay');
    for (const [file,entry] of Object.entries(overlay.files)) {
      if (!coreFiles.includes(file) || !entry.slots || Object.keys(entry).some(key=>key!=='slots')) throw Error('Invalid overlay target: '+file);
      // Script injections must be independently valid statements; expression/object fragments are not extension points.
      const original=fs.readFileSync(path.join(root,'frontend',file),'utf8');
      for (const [id,text] of Object.entries(entry.slots)) {
        if (typeof text !== 'string') throw Error('Invalid private frontend injection');
        if (file.endsWith('.js')) validatePrivateScript(text,handlers);
        else if (file.endsWith('.html')) validateInjection(original,id,text,handlers);
      }
    }
  }
  const rendered = new Map();
  for (const file of coreFiles) rendered.set(file,renderSource(fs.readFileSync(path.join(root,'frontend',file),'utf8'),edition,overlay?.files[file]?.slots));
  if (overlay) for (const file of overlay.extraFiles) {
    if (typeof file !== 'string' || !/^[\w.-]+\.(html|js|css)$/.test(file) || coreFiles.includes(file) || rendered.has(file)) throw Error('Invalid private frontend asset');
    const source=fs.readFileSync(path.join(overlayDirectory,'frontend',file),'utf8');
    for(const script of scripts(source,file))validatePrivateScript(script,handlers);
    rendered.set(file,source);
  }
  for (const [file,source] of rendered) rendered.set(file,source.replaceAll('__PRODUCT_NAME__',productName));
  if (edition === 'core') assertCoreAssets(rendered);
  fs.rmSync(output,{recursive:true,force:true});
  fs.mkdirSync(output,{recursive:true});
  for(const [file,source] of rendered)fs.writeFileSync(path.join(output,file),source);
  esbuild.buildSync({entryPoints:[path.join(root,'frontend','markdown.js')],bundle:true,format:'iife',globalName:'MarkdownView',outfile:path.join(output,'markdown.js'),logLevel:options.quiet?'silent':'info'});
  const katexDist = path.join(root, 'node_modules', 'katex', 'dist');
  if (fs.existsSync(path.join(katexDist, 'katex.min.css'))) {
    fs.copyFileSync(path.join(katexDist, 'katex.min.css'), path.join(output, 'katex.min.css'));
    const katexFonts = path.join(katexDist, 'fonts');
    if (fs.existsSync(katexFonts)) {
      const outFonts = path.join(output, 'fonts');
      fs.mkdirSync(outFonts, { recursive: true });
      for (const f of fs.readdirSync(katexFonts)) {
        if (f.endsWith('.woff2')) fs.copyFileSync(path.join(katexFonts, f), path.join(outFonts, f));
      }
    }
  }
  for (const entry of fs.readdirSync(output, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = entry.name;
    const source=fs.readFileSync(path.join(output,file),'utf8');
    for(const script of scripts(source,file))esbuild.transformSync(script,{loader:'js',target:'es2022'});
  }
  const assets=fs.readdirSync(output, { withFileTypes: true }).filter(e=>e.isFile()).map(e=>e.name).sort().map(file=>({path:file,sha256:hash(fs.readFileSync(path.join(output,file)))}));
  const metadata={schemaVersion:1,edition,productName,features:edition==='pro'?['pro']:[],assets,assetsSha256:hash(JSON.stringify(assets))};
  fs.writeFileSync(path.join(output,'build-variant.json'),JSON.stringify(metadata,null,2)+'\n');
  return metadata;
}
if (require.main === module) {
  const args=process.argv.slice(2),editionArg=args.find(arg=>arg.startsWith('--edition=')),outputArg=args.find(arg=>arg.startsWith('--output='));
  if(args.some(arg=>!arg.startsWith('--edition=')&&!arg.startsWith('--output=')))throw Error('Unknown frontend build argument');
  build({edition:editionArg?.slice('--edition='.length),output:outputArg?.slice('--output='.length)});
}
module.exports={build,renderSource,validatePrivateScript,assertCoreAssets,coreFiles,defaultOverlay};
