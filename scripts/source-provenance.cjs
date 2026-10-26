'use strict';
// Public source provenance: no private repository is discovered or imported.
// V2 hashes ordinal (UTF-16 code-unit sorted) slash paths as UTF8(path NUL sha256 LF).
// Every tracked/nonignored untracked input is included, including docs and this tool.
// Only the obsolete generated root build-provenance.json is explicitly excluded;
// target/dist/.amp must be ignored by Git. The Pro pin itself IS an assembly input.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {execFileSync, spawnSync} = require('node:child_process');
const SCHEMA = 2;
const ALGORITHM = 'sorted-path-sha256-v1';
const POLICY = 'git-nonignored-v2';
const EXCLUDED = ['build-provenance.json'];
const CONTRACT_FILES = ['src-tauri/src/host_extension.rs', 'src-tauri/src/modules.rs', 'src-tauri/src/native_shared.rs', 'src-tauri/src/ai.rs', 'src-tauri/src/session.rs', 'src-tauri/src/request_manager.rs', 'frontend/extension-registry.js', 'frontend/toolbar-controller.js'];
const IDENTITY_KEYS = ['schemaVersion', 'sourceHashAlgorithm', 'sourcePolicy', 'coreSourceSha256', 'coreRevision', 'assemblySourceSha256', 'assemblyRevision', 'contractHash', 'productVersion', 'productName', 'edition', 'buildProfile', 'development', 'publicKeySha256'];
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const json = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
function git(root, args) { return execFileSync('git', ['--no-optional-locks', '-C', root, ...args], {encoding:'utf8', maxBuffer:64 * 1024 * 1024, windowsHide:true}); }
function samePath(a, b) { a = path.resolve(a); b = path.resolve(b); return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b; }
function assertRoot(root) {
  root = path.resolve(root);
  if (!samePath(git(root, ['rev-parse', '--show-toplevel']).trim(), root)) throw Error('Source directory must be a Git repository root: ' + root);
  if (fs.lstatSync(root).isSymbolicLink()) throw Error('Linked source roots are not allowed: ' + root);
  return root;
}
function safeInput(root, relative) {
  if (typeof relative !== 'string' || !relative || relative.includes('\\') || path.posix.isAbsolute(relative) || relative.split('/').some(p => !p || p === '.' || p === '..') || /[\x00-\x1f]/.test(relative)) throw Error('Unsafe source path: ' + relative);
  // Refuse to read secrets or live user data even if accidentally tracked.
  if (/(^|\/)(?:\.userdata|userdata|\.local)(\/|$)/i.test(relative) || /\.(?:pem|key)$/i.test(relative) || /(?:^|\/)(?:signing-private|private-key)(?:[.-]|$)/i.test(relative)) throw Error('Forbidden sensitive source input (not read): ' + relative);
  let current = root;
  const parts = relative.split('/');
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]);
    if (!fs.existsSync(current)) {
      // existsSync is false for dangling links, which must still be rejected.
      try { if (fs.lstatSync(current).isSymbolicLink()) throw Error('Linked source inputs are not allowed: ' + relative); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      return null;
    }
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) throw Error('Linked source inputs are not allowed: ' + relative);
    if (index < parts.length - 1 && !stat.isDirectory()) throw Error('Invalid source parent: ' + relative);
    if (index === parts.length - 1 && !stat.isFile()) throw Error('Non-file source input (including submodules) is not supported: ' + relative);
  }
  return current;
}
function hashFile(file) { return sha(fs.readFileSync(file)); }
function hashRecords(files) { const hash = crypto.createHash('sha256'); for (const file of files) hash.update(file.path + '\0' + file.sha256 + '\n', 'utf8'); return hash.digest('hex'); }
function sourceSnapshot(root) {
  root = assertRoot(root);
  const names = [...new Set(git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean))].sort();
  const files = [];
  for (const name of names) {
    if (EXCLUDED.includes(name)) continue;
    const file = safeInput(root, name);
    if (file) files.push({path:name, sha256:hashFile(file)});
  }
  const head = spawnSync('git', ['-C', root, 'rev-parse', '--verify', '--quiet', 'HEAD'], {encoding:'utf8', windowsHide:true});
  if (head.error) throw head.error;
  let revision = null;
  if (head.status === 0 && /^[a-f0-9]{40,64}$/.test(head.stdout.trim())) revision = head.stdout.trim();
  else {
    const branch = git(root, ['symbolic-ref', '--quiet', 'HEAD']).trim();
    if (!/^refs\/heads\/[^\s]+$/.test(branch)) throw Error('Cannot determine source revision: ' + root);
    const ref = spawnSync('git', ['-C', root, 'show-ref', '--verify', '--quiet', branch], {windowsHide:true});
    if (ref.error) throw ref.error;
    if (ref.status !== 1) throw Error('Source repository is not an unborn branch: ' + root);
  }
  return {schemaVersion:SCHEMA, sourceHashAlgorithm:ALGORITHM, sourcePolicy:POLICY, excludedGeneratedPaths:[...EXCLUDED], revision, workingTree:!revision || git(root, ['status', '--porcelain', '--untracked-files=normal']).trim() ? 'modified' : 'clean', sourceSha256:hashRecords(files), files};
}
function contractHash(coreRoot) {
  const files = [...CONTRACT_FILES].sort().map(name => {
    const file = safeInput(path.resolve(coreRoot), name);
    if (!file) throw Error('Missing shared contract input: ' + name);
    return {path:name, sha256:hashFile(file)};
  });
  return hashRecords(files);
}
function assertPinShape(pin) {
  if (pin.schemaVersion !== SCHEMA || pin.sourceHashAlgorithm !== ALGORITHM || pin.sourcePolicy !== POLICY || JSON.stringify(pin.excludedGeneratedPaths) !== JSON.stringify(EXCLUDED)) throw Error('Core pin schema/policy changed; review source and explicitly migrate with node scripts/pin-core.cjs --record (never automatic)');
  if (!Array.isArray(pin.files) || pin.files.some((file, index) => !file || typeof file.path !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256) || (index && pin.files[index - 1].path >= file.path)) || hashRecords(pin.files) !== pin.sourceSha256) throw Error('Core pin file list/hash is invalid');
  if (!/^[a-f0-9]{64}$/.test(pin.contractHash)) throw Error('Core pin contract hash is invalid');
}
function verifyPin(coreRoot, assemblyRoot) {
  const pinFile = safeInput(assertRoot(assemblyRoot), 'core-source.json');
  if (!pinFile) throw Error('Core source pin is mandatory: core-source.json');
  const pin = json(pinFile);
  assertPinShape(pin);
  const actual = sourceSnapshot(coreRoot);
  if (pin.revision !== actual.revision || pin.sourceSha256 !== actual.sourceSha256 || pin.contractHash !== contractHash(coreRoot) || JSON.stringify(pin.files) !== JSON.stringify(actual.files)) throw Error('Core source differs from the pinned snapshot; review changes and explicitly run node scripts/pin-core.cjs --record before building');
  return actual;
}
function productVersion(root) {
  const conf = json(path.join(root, 'src-tauri/tauri.conf.json'));
  const toml = fs.readFileSync(path.join(root, 'src-tauri/Cargo.toml'), 'utf8');
  const pkg = toml.match(/^\[package\][^\S\r\n]*\r?\n([\s\S]*?)(?=^\[|(?![\s\S]))/m);
  const version = pkg && pkg[1].match(/^version\s*=\s*"([^"]+)"\s*$/m);
  if (!version || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/.test(conf.version) || version[1] !== conf.version) throw Error('Cargo/Tauri product version authority mismatch: ' + root);
  return conf.version;
}
function inspectSources({coreRoot, assemblyRoot = coreRoot, edition = 'core', buildProfile = 'release', development = false}) {
  coreRoot = path.resolve(coreRoot); assemblyRoot = path.resolve(assemblyRoot);
  if (!['core','pro'].includes(edition) || !['debug','release'].includes(buildProfile) || typeof development !== 'boolean') throw Error('Invalid edition/build profile/development context');
  if (buildProfile === 'release' && development) throw Error('Development authorization is forbidden in release builds');
  if (edition === 'core' && !samePath(coreRoot, assemblyRoot)) throw Error('Core assembly must use the public core root');
  const core = edition === 'pro' ? verifyPin(coreRoot, assemblyRoot) : sourceSnapshot(coreRoot);
  const assembly = edition === 'core' ? core : sourceSnapshot(assemblyRoot);
  const version = productVersion(coreRoot);
  if (productVersion(assemblyRoot) !== version) throw Error('Core/Pro product version authority mismatch');
  const productName = edition === 'core' ? 's2ai' : 'Hupomnema';
  if (json(path.join(assemblyRoot, 'src-tauri/tauri.conf.json')).productName !== productName) throw Error('Product brand does not match assembly edition');
  let publicKeySha256 = null;
  if (edition === 'pro') {
    const cargo = fs.readFileSync(path.join(assemblyRoot, 'src-tauri/Cargo.toml'), 'utf8');
    const dependency = cargo.match(/^select2ai-core\s*=\s*\{([^\n]+)\}/m);
    const dependencyPath = dependency && dependency[1].match(/\bpath\s*=\s*"([^"]+)"/);
    if (!dependencyPath || !samePath(path.resolve(assemblyRoot, 'src-tauri', dependencyPath[1]), path.join(coreRoot, 'src-tauri'))) throw Error('Pro Cargo dependency does not point at the verified Core source');
    const keyFile = safeInput(assemblyRoot, 'license-public.json');
    const key = json(keyFile);
    if (key.schemaVersion !== 1 || typeof key.keyId !== 'string' || !key.keyId || /[\r\n]/.test(key.keyId) || typeof key.publicKey !== 'string' || Buffer.from(key.publicKey, 'base64url').length !== 32) throw Error('Invalid assembly license public key');
    publicKeySha256 = hashFile(keyFile);
  }
  return {schemaVersion:SCHEMA, sourceHashAlgorithm:ALGORITHM, sourcePolicy:POLICY, coreSourceSha256:core.sourceSha256, coreRevision:core.revision, assemblySourceSha256:assembly.sourceSha256, assemblyRevision:assembly.revision, contractHash:contractHash(coreRoot), productVersion:version, productName, edition, buildProfile, development, publicKeySha256};
}
function compareSources(before, after) {
  for (const key of IDENTITY_KEYS) if (before[key] !== after[key]) throw Error('Source/build context changed: ' + key + '; rebuild from reviewed inputs');
  return after;
}
function frontendIdentity(options) {
  const root = path.resolve(options.assemblyRoot || options.coreRoot);
  const manifestPath = path.resolve(options.frontendManifestPath || path.join(root, 'dist/build-variant.json'));
  const manifest = json(manifestPath);
  const edition = options.edition || 'core';
  if (manifest.schemaVersion !== 1 || manifest.edition !== edition || JSON.stringify(manifest.features) !== JSON.stringify(edition === 'pro' ? ['pro'] : [])) throw Error('Frontend build edition/features do not match assembly');
  if (manifest.productName !== (edition === 'core' ? 's2ai' : 'Hupomnema')) throw Error('Frontend product brand does not match assembly');
  if (!Array.isArray(manifest.assets) || !manifest.assets.length) throw Error('Frontend asset hashes are missing');
  const assetRoot = path.dirname(manifestPath), names = new Set();
  for (const asset of manifest.assets) {
    if (!asset || typeof asset.path !== 'string' || names.has(asset.path) || !/^[a-f0-9]{64}$/.test(asset.sha256)) throw Error('Invalid/duplicate frontend asset');
    const file = safeInput(assetRoot, asset.path);
    if (!file || hashFile(file) !== asset.sha256) throw Error('Frontend asset changed after build: ' + asset.path);
    names.add(asset.path);
  }
  const actual = [];
  function walk(directory, prefix = '') {
    for (const entry of fs.readdirSync(directory, {withFileTypes:true})) {
      const name = prefix + entry.name;
      if (entry.isSymbolicLink()) throw Error('Linked frontend inputs are not allowed');
      if (entry.isDirectory()) walk(path.join(directory, entry.name), name + '/');
      else if (entry.isFile() && !samePath(path.join(directory, entry.name), manifestPath)) actual.push(name);
      else if (!entry.isFile()) throw Error('Unsupported frontend input');
    }
  }
  walk(assetRoot);
  if (JSON.stringify(actual.sort()) !== JSON.stringify([...names].sort())) throw Error('Frontend asset set differs from the build manifest');
  return hashFile(manifestPath);
}
function validateIdentity(identity) {
  if (!identity || identity.schemaVersion !== SCHEMA || identity.sourceHashAlgorithm !== ALGORITHM || identity.sourcePolicy !== POLICY || IDENTITY_KEYS.some(key => !Object.hasOwn(identity, key)) || !/^[a-f0-9]{64}$/.test(identity.frontendManifestSha256)) throw Error('Executable build identity is missing/invalid');
  for (const key of ['coreSourceSha256','assemblySourceSha256','contractHash']) if (!/^[a-f0-9]{64}$/.test(identity[key])) throw Error('Executable build identity hash is invalid: ' + key);
  if (!['core','pro'].includes(identity.edition) || !['debug','release'].includes(identity.buildProfile) || typeof identity.development !== 'boolean') throw Error('Executable build context is invalid');
  if (identity.productName !== (identity.edition === 'core' ? 's2ai' : 'Hupomnema')) throw Error('Executable product brand is invalid');
  return identity;
}
function readBinaryInfo(exe) {
  const buffer = fs.readFileSync(exe);
  const markers = [...new Set([...buffer.toString('latin1').matchAll(/SELECT2AI_BUILD_IDENTITY_V2_([a-f0-9]+)_END/g)].map(match => match[1]))];
  if (markers.length !== 1 || markers[0].length % 2) throw Error('Executable source identity marker is missing/ambiguous; rebuild the executable');
  let embedded;
  try { embedded = validateIdentity(JSON.parse(Buffer.from(markers[0], 'hex').toString('utf8'))); } catch (error) { throw Error('Invalid executable source identity: ' + error.message); }
  // Execute only the explicit metadata branch, before workers or Tauri/data access.
  // The binary marker alone is not evidence of the program's active build-info path.
  const result = spawnSync(path.resolve(exe), ['--build-info'], {encoding:'utf8', windowsHide:true, timeout:30000, maxBuffer:1024 * 1024});
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error('Executable --build-info failed: ' + result.status);
  let runtime;
  try { runtime = validateIdentity(JSON.parse(result.stdout.trim())); } catch (error) { throw Error('Executable --build-info is invalid: ' + error.message); }
  if (JSON.stringify(runtime) !== JSON.stringify(embedded)) throw Error('Executable runtime metadata differs from its embedded identity');
  return runtime;
}
function verifyBinary(options) {
  const exe = path.resolve(options.exe);
  const beforeHash = hashFile(exe);
  const identity = readBinaryInfo(exe);
  const actual = inspectSources(options);
  if (options.expectedStart) compareSources(options.expectedStart, actual);
  compareSources(actual, identity);
  if (identity.frontendManifestSha256 !== frontendIdentity(options)) throw Error('Executable does not embed this frontend build manifest hash; rebuild the executable');
  const after = inspectSources(options);
  compareSources(actual, after);
  const core = sourceSnapshot(options.coreRoot), assembly = sourceSnapshot(options.assemblyRoot || options.coreRoot);
  if (core.sourceSha256 !== identity.coreSourceSha256 || core.revision !== identity.coreRevision || assembly.sourceSha256 !== identity.assemblySourceSha256 || assembly.revision !== identity.assemblyRevision) throw Error('Source changed during final executable provenance verification');
  if (frontendIdentity(options) !== identity.frontendManifestSha256) throw Error('Frontend changed during final executable provenance verification');
  if (hashFile(exe) !== beforeHash) throw Error('Executable changed during source verification');
  return {identity, exeSha256:beforeHash, core, assembly};
}
function assertUnlinkedOutput(file, createParents = false) {
  file = path.resolve(file);
  let current = path.parse(file).root;
  const parts = file.slice(current.length).split(path.sep).filter(Boolean);
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]);
    const leaf = index === parts.length - 1;
    let stat;
    try { stat = fs.lstatSync(current); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!leaf && createParents) { fs.mkdirSync(current); stat = fs.lstatSync(current); }
      else continue;
    }
    if (stat.isSymbolicLink()) throw Error('Linked provenance output or parent is not allowed: ' + current);
    if ((!leaf && !stat.isDirectory()) || (leaf && (!stat.isFile() || stat.nlink > 1))) throw Error('Provenance output must be an unlinked regular file with directory parents: ' + current);
  }
  return file;
}
function ensureGeneratedOutput(file, options) {
  file = path.resolve(file);
  for (const root of new Set([path.resolve(options.coreRoot), path.resolve(options.assemblyRoot || options.coreRoot)])) {
    const relative = path.relative(root, file);
    if (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)) {
      const ignored = spawnSync('git', ['-C', root, 'check-ignore', '--quiet', '--no-index', '--', relative], {windowsHide:true});
      if (ignored.error) throw ignored.error;
      if (ignored.status !== 0 || !/^(?:target|\.amp|src-tauri[\\/]target)[\\/]/.test(relative)) throw Error('Provenance outputs must be in ignored target/.amp, outside source inputs: ' + file);
    }
  }
  assertUnlinkedOutput(file, true);
}
function writeGenerated(file, content, options) {
  ensureGeneratedOutput(file, options);
  file = path.resolve(file);
  const temporary = path.join(path.dirname(file), '.' + path.basename(file) + '.' + crypto.randomBytes(12).toString('hex') + '.tmp');
  let descriptor;
  try {
    assertUnlinkedOutput(temporary);
    descriptor = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(descriptor, content);
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor); descriptor = undefined;
    // Recheck immediately before rename; never unlink an existing destination as
    // a Windows fallback. On failure the original file remains untouched.
    assertUnlinkedOutput(file);
    assertUnlinkedOutput(temporary);
    fs.renameSync(temporary, file);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    try { assertUnlinkedOutput(temporary); fs.rmSync(temporary, {force:true}); } catch (_) { /* Refuse to follow an output substituted with a link. */ }
  }
}
function receiptBody(result) { return {schemaVersion:SCHEMA, identity:result.identity, exeSha256:result.exeSha256, core:result.core, assembly:result.assembly}; }
function createReceipt(options) {
  const result = verifyBinary(options), body = receiptBody(result);
  const receipt = {...body, receiptSha256:sha(JSON.stringify(body))};
  writeGenerated(options.receiptPath, JSON.stringify(receipt, null, 2) + '\n', options);
  // No success evidence survives a write-time source or executable change.
  try { const after = verifyBinary({...options, expectedStart:result.identity}); if (after.exeSha256 !== result.exeSha256) throw Error('Executable changed while creating receipt'); }
  catch (error) { assertUnlinkedOutput(options.receiptPath); fs.rmSync(options.receiptPath, {force:true}); throw error; }
  return receipt;
}
function verifyReceipt(options) {
  const receipt = json(options.receiptPath);
  const result = verifyBinary(options), body = receiptBody(result);
  if (receipt.schemaVersion !== SCHEMA || receipt.receiptSha256 !== sha(JSON.stringify(body)) || JSON.stringify(receipt) !== JSON.stringify({...body, receiptSha256:sha(JSON.stringify(body))})) throw Error('Build receipt differs from the actual executable/current source or was tampered with');
  return receipt;
}
function parseArgs(argv) {
  const command = argv.shift(), options = {};
  const fields = {'--core-root':'coreRoot','--assembly-root':'assemblyRoot','--edition':'edition','--profile':'buildProfile','--exe':'exe','--frontend-manifest':'frontendManifestPath','--output':'output','--start':'start','--receipt':'receiptPath'};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--development') options.development = true;
    else if (fields[argv[i]] && argv[i + 1] && !argv[i + 1].startsWith('--')) options[fields[argv[i]]] = argv[++i];
    else throw Error('Unknown/missing provenance argument: ' + argv[i]);
  }
  options.coreRoot = path.resolve(options.coreRoot || path.join(__dirname, '..'));
  options.assemblyRoot = path.resolve(options.assemblyRoot || options.coreRoot);
  options.edition ||= 'core'; options.buildProfile ||= 'release'; options.development ||= false;
  return {command, options};
}
function cli(argv) {
  const {command, options} = parseArgs([...argv]);
  if (command === 'snapshot') return sourceSnapshot(options.coreRoot);
  if (command === 'inspect') return inspectSources(options);
  if (command === 'pin-verify') return verifyPin(options.coreRoot, options.assemblyRoot);
  if (command === 'verify') return options.receiptPath ? verifyReceipt(options) : verifyBinary(options);
  if (command === 'receipt') return createReceipt({...options, receiptPath:options.output});
  if (command === 'build-start') {
    const identity = inspectSources(options);
    writeGenerated(options.output, JSON.stringify(identity) + '\n', options);
    // Watching every source directory captures additions; the Rust caller also
    // emits an intentionally absent sentinel to prohibit cached pin validation.
    for (const root of new Set([options.coreRoot, options.assemblyRoot])) {
      const directories = new Set([root]);
      for (const file of sourceSnapshot(root).files) {
        console.log('cargo:rerun-if-changed=' + path.join(root, file.path));
        let directory = path.dirname(path.join(root, file.path));
        while (directory !== root) { directories.add(directory); directory = path.dirname(directory); }
      }
      for (const directory of directories) console.log('cargo:rerun-if-changed=' + directory);
    }
    return null;
  }
  if (command === 'build-finish') {
    const identity = inspectSources(options);
    compareSources(json(options.start), identity);
    identity.frontendManifestSha256 = frontendIdentity(options);
    writeGenerated(options.output, JSON.stringify(identity), options);
    console.log('cargo:rustc-env=SELECT2AI_BUILD_IDENTITY_JSON=' + JSON.stringify(identity));
    console.log('cargo:rustc-env=SELECT2AI_BUILD_IDENTITY_HEX=' + Buffer.from(JSON.stringify(identity)).toString('hex'));
    console.log('cargo:rustc-env=SELECT2AI_FRONTEND_SHA256=' + identity.frontendManifestSha256);
    return null;
  }
  throw Error('Usage: source-provenance.cjs snapshot|inspect|pin-verify|verify|receipt|build-start|build-finish [--core-root path --assembly-root path --edition core|pro --profile debug|release --exe path --output path --start path --receipt path]');
}
if (require.main === module) {
  try { const result = cli(process.argv.slice(2)); if (result !== null) console.log(JSON.stringify(result, null, 2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = {SCHEMA, ALGORITHM, POLICY, EXCLUDED, CONTRACT_FILES, sourceSnapshot, hashFile, hashRecords, contractHash, verifyPin, productVersion, inspectSources, compareSources, frontendIdentity, validateIdentity, readBinaryInfo, verifyBinary, createReceipt, verifyReceipt, cli};
