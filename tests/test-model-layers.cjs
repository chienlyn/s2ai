'use strict';
// Settings endpoint model layers. Exercises the settings.html helpers in a
// small DOM, not a packaged EXE or a release compile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'settings.html'), 'utf8');
const script = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(match => match[1]).find(text => text.includes('function scheduleAutoSave'));
assert.ok(script, 'settings script');
new vm.Script(script);

function extractFunction(source, name) {
  const at = source.indexOf('function ' + name + '(');
  assert.notEqual(at, -1, name);
  const start = source.slice(Math.max(0, at - 6), at) === 'async ' ? at - 6 : at;
  let quote = null;
  let depth = 0;
  let started = false;
  for (let j = source.indexOf('{', start); j < source.length; j++) {
    const ch = source[j];
    const next = source[j + 1];
    if (quote) {
      if (ch === '\\') { j++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && next === '/') { j = source.indexOf('\n', j); if (j < 0) break; continue; }
    if (ch === '/' && next === '*') { j = source.indexOf('*/', j + 2) + 1; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '{') { depth++; started = true; }
    else if (ch === '}') {
      depth--;
      if (started && depth === 0) return source.slice(start, j + 1);
    }
  }
  throw new Error('unclosed ' + name);
}

assert.equal(script.includes('cfg.promptProfiles.splice(i,1)'), true, 'profile card removal still deletes the profile');
assert.equal(extractFunction(script, 'setModelQuickAccess').includes('splice'), false, 'quick-access toggle must not delete the profile');
assert.equal(extractFunction(script, 'removeSelectedModel').includes('defaultProfileId'), true);
assert.equal(script.includes('data-field="model"'), true);
assert.equal(script.includes('class="model-layers"'), true);
assert.equal(script.includes('加入可选'), true);
assert.equal(script.includes('设为默认'), true);

class El {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.children = [];
    this.dataset = {};
    this.attributes = {};
    this.className = '';
    this.id = '';
    this.hidden = false;
    this.disabled = false;
    this.type = '';
    this.checked = false;
    this.value = '';
    this._text = '';
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node == null) continue;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) {
    this.children = [];
    if (nodes.length) this.append(...nodes);
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; }
  get textContent() {
    let text = this._text || '';
    for (const child of this.children) text += typeof child === 'string' ? child : child.textContent;
    return text;
  }
  set textContent(value) {
    this._text = String(value ?? '');
    this.children = [];
  }
  querySelector(selector) { return queryAll(this, selector)[0] || null; }
  querySelectorAll(selector) { return queryAll(this, selector); }
}

function descendants(root) {
  const found = [];
  for (const child of root.children || []) {
    if (typeof child === 'string') continue;
    found.push(child, ...descendants(child));
  }
  return found;
}
function matchSimple(el, simple) {
  if (simple.startsWith('#')) return el.id === simple.slice(1);
  if (simple.startsWith('.')) return el.className.split(/\s+/).includes(simple.slice(1));
  if (simple.startsWith('[') && simple.endsWith(']')) {
    const body = simple.slice(1, -1);
    const eq = body.indexOf('=');
    const name = body.slice(0, eq);
    const value = body.slice(eq + 1);
    if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      return el.dataset[key] === value;
    }
    return el.getAttribute(name) === value;
  }
  return el.tagName === simple.toUpperCase();
}
function queryAll(root, selector) {
  const tokens = [];
  let i = 0;
  let needCombinator = false;
  while (i < selector.length) {
    if (selector[i] === ' ' || selector[i] === '>') {
      let combinator = ' ';
      while (selector[i] === ' ' || selector[i] === '>') {
        if (selector[i] === '>') combinator = '>';
        i++;
      }
      tokens.push({combinator});
      needCombinator = false;
      continue;
    }
    if (needCombinator) tokens.push({combinator: ' '});
    let j = i;
    while (j < selector.length && selector[j] !== ' ' && selector[j] !== '>') j++;
    tokens.push({simple: selector.slice(i, j)});
    i = j;
    needCombinator = true;
  }
  let matched = descendants(root).filter(el => matchSimple(el, tokens[0].simple));
  for (let index = 1; index < tokens.length; index += 2) {
    const poolFor = tokens[index].combinator === '>'
      ? node => node.children.filter(child => typeof child !== 'string')
      : node => descendants(node);
    const next = [];
    for (const node of matched) for (const el of poolFor(node)) if (matchSimple(el, tokens[index + 1].simple)) next.push(el);
    matched = next;
  }
  return matched;
}

const document = new El('document');
document.createElement = tag => new El(tag);
document.getElementById = id => [document, ...descendants(document)].find(el => el.id === id) || null;
const provs = document.createElement('div');
provs.id = 'provs';
document.append(provs);

const names = ['modelProfileId', 'modelProfileLabel', 'selectedModelProfiles', 'renderModelLayers', 'renderSelectedModels', 'renderQuickModels', 'setModelQuickAccess', 'removeSelectedModel', 'addSelectableModel', 'setProviderDefaultModel', 'refreshFetchedModelBars', 'renderFetchedModels', 'u', 'test'];
const source = names.map(name => extractFunction(script, name)).join('\n');
const context = vm.createContext({
  assert, document, console,
  Modules: {permits: profile => !profile?.pi},
  cfg: {
    aiProviders: [
      {id: 'prov-1', name: '主端点', baseUrl: 'http://fixture/v1', apiKey: '', model: 'endpoint-default'},
      {id: 'prov-2', name: '备用', baseUrl: 'http://fixture/v1', apiKey: '', model: 'other'}
    ],
    defaultProviderId: 'prov-2',
    defaultProfileId: 'hand-made',
    promptProfiles: [
      {id: 'hand-made', name: '手写', systemPrompt: '', modelOverride: 'endpoint-default', quickAccess: true},
      {id: 'model-prov-1-legacy', name: 'legacy', systemPrompt: '', modelOverride: 'legacy'},
      {id: 'model-prov-1-openai/gpt-4', name: '写作', systemPrompt: '', modelOverride: 'openai/gpt-4', quickAccess: true, pi: {launcher: 'hidden'}}
    ]
  },
  saves: 0,
  profileRenders: 0,
  fetchedProviderModels: new Map(),
  scheduleAutoSave() { context.saves++; },
  renderProfiles() { context.profileRenders++; context.renderModelLayers(); context.refreshFetchedModelBars(); },
  renameEntry() {},
  invoke: async () => ['openai/gpt-4', 'mini']
});
context.context = context;
vm.runInContext(source + `
  this.renderModelLayers = renderModelLayers;
  this.refreshFetchedModelBars = refreshFetchedModelBars;
  this.addSelectableModel = addSelectableModel;
  this.removeSelectedModel = removeSelectedModel;
  this.setModelQuickAccess = setModelQuickAccess;
  this.setProviderDefaultModel = setProviderDefaultModel;
  this.test = test;
  this.modelProfileId = modelProfileId;
`, context);

function mount(provider, index) {
  const card = document.createElement('section');
  card.className = 'prov';
  card.dataset.id = provider.id;
  const heading = document.createElement('h4');
  heading.textContent = provider.name;
  const input = document.createElement('input');
  input.dataset.field = 'model';
  input.value = provider.model;
  const layers = document.createElement('div');
  layers.className = 'model-layers';
  layers.dataset.provider = provider.id;
  const models = document.createElement('div');
  models.id = 'models-' + index;
  const bar = document.createElement('div');
  bar.id = 'model-bar-' + index;
  card.append(heading, input, layers, models, bar);
  provs.append(card);
  return card;
}
for (const [index, provider] of context.cfg.aiProviders.entries()) mount(provider, index);

function layer(providerId) {
  return document.querySelectorAll('#provs .model-layers').find(node => node.dataset.provider === providerId);
}
function rows(providerId) { return layer(providerId).querySelectorAll('.model-selected-row'); }
function chips(providerId) { return layer(providerId).querySelectorAll('.model-chip'); }
function empty(providerId, which) { return layer(providerId).querySelectorAll('.model-empty').find(node => node.dataset.layer === which); }

context.renderModelLayers();
assert.deepEqual(rows('prov-1').map(row => row.dataset.profileId), ['model-prov-1-legacy'], '已选 is the model-{provider}-{modelOverride} profile, not every profile');
assert.equal(rows('prov-1')[0].querySelector('[data-field=quick-access]').checked, false, 'legacy model profile without quickAccess starts unchecked');
assert.equal(chips('prov-1').length, 0, 'unchecked legacy profile is not in 快捷栏');
assert.equal(empty('prov-1', 'quick').textContent, '暂无快捷模型');
assert.equal(rows('prov-2').length, 0);
assert.equal(empty('prov-2', 'selected').textContent, '暂无已选模型');
assert.equal(empty('prov-2', 'quick').textContent, '暂无快捷模型');
assert.equal(context.cfg.promptProfiles.some(profile => profile.id === 'hand-made' && profile.quickAccess === true), true, 'hand-made profile is untouched');

const beforeAdd = context.saves;
context.addSelectableModel(context.cfg.aiProviders[0], 'mini');
assert.equal(context.saves, beforeAdd + 1, '加入可选 schedules auto-save');
const added = context.cfg.promptProfiles.find(profile => profile.id === 'model-prov-1-mini');
assert.equal(added.modelOverride, 'mini');
assert.equal(added.quickAccess, false);
assert.equal(added.name, 'mini');
assert.deepEqual(rows('prov-1').map(row => row.dataset.profileId), ['model-prov-1-legacy', 'model-prov-1-mini']);
assert.equal(chips('prov-1').length, 0);
const again = context.cfg.promptProfiles.length;
context.addSelectableModel(context.cfg.aiProviders[0], 'mini');
assert.equal(context.cfg.promptProfiles.length, again, '加入可选 does not duplicate a profile');

const miniRow = rows('prov-1').find(row => row.dataset.profileId === 'model-prov-1-mini');
const beforeToggle = context.cfg.promptProfiles.length;
const miniBox = miniRow.querySelector('[data-field=quick-access]');
miniBox.checked = true;
miniBox.onchange();
assert.equal(context.cfg.promptProfiles.length, beforeToggle, 'checking quick access keeps the profile');
assert.equal(context.cfg.promptProfiles.find(profile => profile.id === 'model-prov-1-mini').quickAccess, true);
assert.deepEqual(chips('prov-1').map(chip => chip.dataset.profileId), ['model-prov-1-mini']);
assert.equal(rows('prov-1').some(row => row.dataset.profileId === 'model-prov-1-mini'), true);

const saved = JSON.parse(JSON.stringify(context.cfg));
context.cfg.promptProfiles = [];
context.renderModelLayers();
assert.equal(rows('prov-1').length, 0);
vm.runInContext('cfg = JSON.parse(JSON.stringify(saved)); renderModelLayers();', Object.assign(context, {saved}));
assert.equal(context.cfg.promptProfiles.find(profile => profile.id === 'model-prov-1-mini').quickAccess, true);
assert.deepEqual(rows('prov-1').map(row => row.dataset.profileId), ['model-prov-1-legacy', 'model-prov-1-mini']);
assert.equal(rows('prov-1').find(row => row.dataset.profileId === 'model-prov-1-mini').querySelector('[data-field=quick-access]').checked, true);
assert.equal(rows('prov-1').find(row => row.dataset.profileId === 'model-prov-1-legacy').querySelector('[data-field=quick-access]').checked, false);
assert.deepEqual(chips('prov-1').map(chip => chip.dataset.profileId), ['model-prov-1-mini'], 'reopen keeps both layers');

chips('prov-1')[0].querySelector('button').onclick();
const unchecked = context.cfg.promptProfiles.find(profile => profile.id === 'model-prov-1-mini');
assert.equal(unchecked.quickAccess, false);
assert.equal(context.cfg.promptProfiles.filter(profile => profile.id === 'model-prov-1-mini').length, 1, '移出快捷栏 does not delete 已选');
assert.equal(chips('prov-1').length, 0);
assert.equal(rows('prov-1').find(row => row.dataset.profileId === 'model-prov-1-mini').querySelector('[data-field=quick-access]').checked, false);

context.cfg.defaultProfileId = 'model-prov-1-mini';
unchecked.quickAccess = true;
context.renderModelLayers();
const countBeforeRemove = context.cfg.promptProfiles.length;
rows('prov-1').find(row => row.dataset.profileId === 'model-prov-1-mini').querySelector('button').onclick();
assert.equal(context.cfg.promptProfiles.some(profile => profile.id === 'model-prov-1-mini'), false, '移除 deletes the profile');
assert.equal(context.cfg.promptProfiles.length, countBeforeRemove - 1);
assert.equal(context.cfg.defaultProfileId, null, 'removing the default profile clears defaultProfileId');
assert.equal(rows('prov-1').some(row => row.dataset.profileId === 'model-prov-1-mini'), false);
assert.equal(chips('prov-1').length, 0, 'removal also drops quick access');
assert.equal(context.cfg.promptProfiles.some(profile => profile.id === 'model-prov-1-legacy'), true);
assert.equal(context.cfg.promptProfiles.some(profile => profile.id === 'hand-made'), true);

rows('prov-1')[0].querySelector('button').onclick();
assert.equal(context.cfg.promptProfiles.some(profile => profile.id === 'model-prov-1-legacy'), false);
assert.equal(rows('prov-1').length, 0);
assert.equal(empty('prov-1', 'selected').textContent, '暂无已选模型');
assert.equal(empty('prov-1', 'quick').textContent, '暂无快捷模型', 'both layers can be empty');

const profilesBeforeDefault = JSON.parse(JSON.stringify(context.cfg.promptProfiles));
context.setProviderDefaultModel(0, 'mini');
assert.equal(context.cfg.aiProviders[0].model, 'mini');
assert.equal(document.querySelectorAll('#provs > .prov')[0].querySelector('[data-field=model]').value, 'mini');
assert.equal(context.cfg.defaultProviderId, 'prov-2', '设为默认 does not change the default endpoint');
assert.equal(context.cfg.defaultProfileId, null);
assert.equal(JSON.stringify(context.cfg.promptProfiles), JSON.stringify(profilesBeforeDefault), '设为默认 does not change profiles');

(async () => {
await context.test(0);
assert.match(document.getElementById('models-0').textContent, /^✓ openai\/gpt-4, mini$/);
const bar = document.getElementById('model-bar-0');
assert.deepEqual(bar.querySelectorAll('.model-bar-row').map(row => row.dataset.model), ['openai/gpt-4', 'mini']);
const mini = bar.querySelectorAll('.model-bar-row').find(row => row.dataset.model === 'mini');
const buttons = mini.querySelectorAll('button');
assert.equal(buttons[0].textContent, '设为默认');
assert.equal(buttons[0].getAttribute('aria-pressed'), 'true');
assert.equal(buttons[1].textContent, '加入可选');
assert.equal(buttons[1].disabled, false);
buttons[1].onclick();
assert.equal(context.cfg.promptProfiles.some(profile => profile.id === 'model-prov-1-mini' && profile.modelOverride === 'mini' && profile.quickAccess === false), true);
assert.equal(bar.querySelectorAll('.model-bar-row').find(row => row.dataset.model === 'mini').querySelectorAll('button')[1].disabled, true);
assert.equal(bar.querySelectorAll('.model-bar-row').find(row => row.dataset.model === 'mini').querySelectorAll('button')[1].textContent, '已加入');
const endpointBefore = context.cfg.defaultProviderId;
const profileBefore = context.cfg.defaultProfileId;
bar.querySelectorAll('.model-bar-row').find(row => row.dataset.model === 'openai/gpt-4').querySelector('button').onclick();
assert.equal(context.cfg.aiProviders[0].model, 'openai/gpt-4');
assert.equal(context.cfg.defaultProviderId, endpointBefore);
assert.equal(context.cfg.defaultProfileId, profileBefore);
assert.equal(context.cfg.promptProfiles.filter(profile => profile.pi).length, 1, 'hidden profile stays in the saved list');

context.invoke = async () => { throw new Error('down'); };
await context.test(0);
assert.match(document.getElementById('models-0').textContent, /^✗ /);
assert.equal(document.getElementById('model-bar-0').querySelectorAll('.model-bar-row').length, 0);

assert.equal(JSON.parse(JSON.stringify(context.cfg)).promptProfiles.some(profile => profile.id === 'model-prov-1-mini' && profile.quickAccess === false), true, 'auto-save payload keeps an unchecked profile');
console.log('PASS model layers: 已选, 快捷栏, 加入可选, 设为默认, auto-save payload shape');
})().catch(error => { console.error(error); process.exitCode = 1; });
