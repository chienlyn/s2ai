'use strict';

// Static data collection only: no cargo/npm commands, builds, or dependency changes.
// Usage: node scripts/collect-third-party-notices.cjs [--download] [--strict] [--extra-cargo-lock=<absolute path>]
// --download fetches checksum-verified locked archives and commit-pinned upstream
// license files when local sources do not contain them. Default is offline.
// --strict exits nonzero when any missing item remains (reports are still written).
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const root = path.resolve(__dirname, '..');
const out = path.join(root, 'third-party-licenses');
const args = new Set(process.argv.slice(2));
const extraLockArgs = [...args].filter(arg => arg.startsWith('--extra-cargo-lock='));
if (extraLockArgs.length > 1) throw new Error('Only one --extra-cargo-lock is supported');
const extraLockPath = extraLockArgs.length ? extraLockArgs[0].slice('--extra-cargo-lock='.length) : null;
if (extraLockPath !== null && (!extraLockPath || !path.isAbsolute(extraLockPath))) throw new Error('--extra-cargo-lock requires an absolute path');
for (const arg of args) {
  if (!['--download', '--strict'].includes(arg) && !arg.startsWith('--extra-cargo-lock=')) throw new Error('Unknown collector argument');
}
const download = args.has('--download');
const hash = (data, algorithm = 'sha256') => crypto.createHash(algorithm).update(data).digest('hex');
const posix = value => value.split(path.sep).join('/');
const read = file => fs.readFileSync(file, 'utf8');
const exists = file => fs.existsSync(file);
const safe = value => value.replace(/[^a-zA-Z0-9._+-]/g, '_');
const locks = ['package-lock.json', 'src-tauri/Cargo.lock'];
const inputs = [...locks, 'src-tauri/Cargo.toml'];
const inputPaths = Object.fromEntries(inputs.map(file => [file, path.join(root, file)]));
if (extraLockPath) {
  // Never export the private checkout location or lockfile contents.
  const label = `extra-cargo-lock/${path.basename(extraLockPath)}`;
  inputs.push(label);
  inputPaths[label] = extraLockPath;
}
const snapshots = Object.fromEntries(inputs.map(file => [file, fs.readFileSync(inputPaths[file])]));
const inputHashes = Object.fromEntries(inputs.map(file => [file, hash(snapshots[file])]));
const npmLock = JSON.parse(snapshots['package-lock.json']);
if (!npmLock.packages) throw new Error('package-lock v2/v3 packages map required');
const cargoText = snapshots['src-tauri/Cargo.lock'].toString('utf8');

function tomlString(text, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = text.match(new RegExp(`^${escaped}\\s*=\\s*("(?:[^"\\\\]|\\\\.)*"|'[^']*')`, 'm'));
  if (!match) return null;
  return match[1][0] === '"' ? JSON.parse(match[1]) : match[1].slice(1, -1);
}
function packageSection(text) {
  return text.match(/^\[package\][ \t]*\r?\n([\s\S]*?)(?=^\[|$(?![\s\S]))/m)?.[1] || '';
}
const appName = tomlString(packageSection(snapshots['src-tauri/Cargo.toml'].toString('utf8')), 'name');
const cargoPackages = [];
for (const label of ['src-tauri/Cargo.lock', ...inputs.filter(file => file.startsWith('extra-cargo-lock/'))]) {
  for (const block of snapshots[label].toString('utf8').split(/^\[\[package\]\][ \t]*\r?\n/m).slice(1)) {
    const item = Object.fromEntries(['name', 'version', 'source', 'checksum'].map(key => [key, tomlString(block, key)]));
    if (!item.name || !item.version) throw new Error('Unsupported Cargo.lock package entry');
    const previous = cargoPackages.find(pkg => pkg.name === item.name && pkg.version === item.version && pkg.source === item.source);
    if (previous) {
      if (previous.checksum !== item.checksum) throw new Error('Cargo lockfiles disagree on a package checksum');
      previous.lockInputs.push(label);
    } else cargoPackages.push({ ...item, lockInputs: [label] });
  }
}
const cargoHome = process.env.CARGO_HOME || path.join(os.homedir(), '.cargo');
const registryRoot = path.join(cargoHome, 'registry');
function directories(dir) {
  return exists(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => path.join(dir, e.name)) : [];
}
const sourceRegistries = directories(path.join(registryRoot, 'src'));
const cacheRegistries = directories(path.join(registryRoot, 'cache'));
const licenseName = name => /(?:^|[-_. ])(?:licen[cs]e[s]?|copying|copyright|notice[s]?|unlicense)(?:$|[-_. ])/i.test(name)
  || /^(?:licen[cs]e[s]?|copying|copyright|notice[s]?|unlicense)$/i.test(name)
  || /^ofl(?:\.txt)?$/i.test(name);
const legalDirectory = name => /^(?:licen[cs]es?|legal|notices?)$/i.test(name);
const skipDirectory = name => ['node_modules', '.git', 'target', '.cache'].includes(name);

function collectLocal(dir, ecosystem) {
  const files = new Map();
  function walk(current, inheritedLegal = false) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      const rel = posix(path.relative(dir, full));
      if (entry.isDirectory() && !skipDirectory(entry.name)) walk(full, inheritedLegal || legalDirectory(entry.name));
      else if (entry.isFile() && (licenseName(entry.name) || inheritedLegal)) files.set(rel, fs.readFileSync(full));
    }
  }
  walk(dir);
  const metadata = ecosystem === 'npm' ? 'package.json' : 'Cargo.toml';
  for (const file of [metadata, '.cargo_vcs_info.json']) {
    if (exists(path.join(dir, file))) files.set(file, fs.readFileSync(path.join(dir, file)));
  }
  return { files, readFile: rel => {
    const resolved = path.resolve(dir, rel);
    if (!resolved.startsWith(dir + path.sep)) return null;
    return exists(resolved) && fs.statSync(resolved).isFile() ? fs.readFileSync(resolved) : null;
  }};
}

// Parse regular files from tar.gz in memory; no archive path is extracted to disk.
// GNU/PAX long paths are supported; links and special files are never followed.
function tarFiles(compressed) {
  const data = zlib.gunzipSync(compressed, { maxOutputLength: 256 * 1024 * 1024 });
  const files = new Map();
  let pendingName = null;
  let pax = {};
  const string = bytes => bytes.toString('utf8').replace(/\0.*$/s, '');
  for (let offset = 0; offset + 512 <= data.length;) {
    const header = data.subarray(offset, offset + 512);
    if (header.every(value => value === 0)) break;
    const size = parseInt(string(header.subarray(124, 136)).trim() || '0', 8);
    if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > data.length) throw new Error('Invalid tar entry size');
    const body = data.subarray(offset + 512, offset + 512 + size);
    const type = String.fromCharCode(header[156]);
    const prefix = string(header.subarray(345, 500));
    const shortName = (prefix ? prefix + '/' : '') + string(header.subarray(0, 100));
    if (type === 'L') pendingName = string(body).replace(/\n$/, '');
    else if (type === 'x' || type === 'g') {
      const values = {};
      let index = 0;
      while (index < body.length) {
        const space = body.indexOf(32, index);
        const length = Number(body.subarray(index, space).toString());
        if (space < 0 || !length || index + length > body.length) throw new Error('Invalid PAX record');
        const line = body.subarray(space + 1, index + length - 1).toString('utf8');
        const equal = line.indexOf('=');
        values[line.slice(0, equal)] = line.slice(equal + 1);
        index += length;
      }
      pax = { ...pax, ...values };
    } else {
      const archiveName = pax.path || pendingName || shortName;
      const relative = archiveName.split('/').slice(1).join('/');
      if ((type === '0' || type === '\0') && relative && !relative.split('/').some(part => part === '..' || part === '') && !relative.startsWith('/') && !relative.includes('\\')) {
        files.set(relative, Buffer.from(body));
      }
      pendingName = null;
      pax = {};
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return { files, readFile: rel => files.get(posix(rel)) || null };
}
async function fetchBytes(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error('Only HTTPS sources without credentials are supported');
  const response = await fetch(parsed, { signal: AbortSignal.timeout(45000), headers: { 'User-Agent': 'Select2AI-license-collector/1' } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}
function checkNpmIntegrity(bytes, integrity) {
  const supported = (integrity || '').split(/\s+/).map(token => token.match(/^(sha256|sha384|sha512)-(.+)$/)).filter(Boolean);
  if (!supported.length) throw new Error('No supported locked archive integrity');
  if (!supported.some(m => crypto.createHash(m[1]).update(bytes).digest('base64') === m[2])) throw new Error('Locked archive integrity mismatch');
}
function selectedFiles(source) {
  return [...source.files].filter(([name]) => licenseName(path.posix.basename(name)) || name.split('/').slice(0, -1).some(legalDirectory));
}
function textEvidence(source, file) {
  const cached = source.readFile(file + '.initial-comment.txt');
  if (cached) return cached;
  const bytes = source.readFile(file);
  if (!bytes) return null;
  // SQLite's amalgamation banner precedes the actual copyright dedication.
  // Preserve the first legal comment verbatim, including its original date.
  const text = bytes.toString('utf8').replace(/^\uFEFF/, '').slice(0, 65536);
  const match = [...text.matchAll(/\/\*[\s\S]*?\*\//g)].find(item => /copyright|public domain|permission|license/i.test(item[0]));
  if (match) return Buffer.from(match[0] + '\n');
  return null;
}
function distributionClass(record) {
  if (record.scope === 'build-tool-only-superset') return 'build-only-not-shipped-in-Windows-application';
  if (['libappindicator-sys', 'linux-raw-sys', 'r-efi', 'winapi-i686-pc-windows-gnu', 'winapi-x86_64-pc-windows-gnu'].includes(record.name)) return 'non-Windows-MSVC-target-lock-superset';
  return 'possible-Windows-runtime-review-required';
}
async function pool(items, work) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(8, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await work(items[index]);
    }
  }));
  return results;
}

const records = [];
const usedOutput = new Set();
function saveBytes(relative, bytes) {
  const destination = path.join(out, ...relative.split('/'));
  if (!destination.startsWith(out + path.sep)) throw new Error('Unsafe output path');
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, bytes);
  usedOutput.add(posix(relative));
}
function cacheFile(record) {
  return path.join(out, 'metadata', record.id + '.json');
}
function cachedSource(record) {
  const file = cacheFile(record);
  if (!exists(file)) return null;
  try {
    const metadata = JSON.parse(read(file));
    if (metadata.lockIdentity !== record.lockIdentity) return null;
    const files = new Map();
    for (const entry of metadata.files) {
      const destination = path.resolve(out, entry.path);
      if (!destination.startsWith(out + path.sep)) return null;
      const bytes = fs.readFileSync(destination);
      if (hash(bytes) !== entry.sha256) return null;
      files.set(entry.sourcePath, bytes);
    }
    return { files, readFile: rel => files.get(rel) || null, cachedMetadata: metadata };
  } catch { return null; }
}
async function upstreamLicense(record, source) {
  // Only a commit supplied by the exact crate archive is used; never HEAD/main.
  const vcsBytes = source.readFile('.cargo_vcs_info.json');
  if (!vcsBytes || !record.repository) return [];
  let vcs;
  try { vcs = JSON.parse(vcsBytes); } catch { return []; }
  const commit = vcs.git?.sha1;
  const repo = record.repository.match(/^https:\/\/github\.com\/([^/]+)\/([^/#]+?)(?:\.git)?\/?$/i);
  if (!repo || !/^[a-f0-9]{40}$/i.test(commit || '')) return [];
  const fetched = [];
  for (const name of ['LICENSE', 'LICENSE-MIT', 'LICENSE-APACHE', 'LICENSE.txt', 'LICENSE.md', 'COPYING', 'NOTICE']) {
    const url = `https://raw.githubusercontent.com/${repo[1]}/${repo[2]}/${commit}/${name}`;
    try {
      const bytes = await fetchBytes(url);
      if (!bytes.length || /<html/i.test(bytes.subarray(0, 100).toString())) continue;
      fetched.push([`upstream/${name}`, bytes]);
      record.upstreamSources.push({ file: `upstream/${name}`, url, sha256: hash(bytes), commit });
    } catch (error) {
      if (error.message !== 'HTTP 404') record.warnings.push(`Upstream ${name}: ${error.message}`);
    }
  }
  return fetched;
}
function metadataFromSource(record, source) {
  if (record.ecosystem === 'npm') {
    const bytes = source.readFile('package.json');
    if (!bytes) return false;
    const pkg = JSON.parse(bytes);
    if (pkg.name !== record.name || pkg.version !== record.version) return false;
    record.license = typeof pkg.license === 'string' ? pkg.license : pkg.license?.type || (pkg.licenses ? JSON.stringify(pkg.licenses) : record.license);
    record.repository = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url || null;
    record.attributionMetadata = { author: pkg.author || null, contributors: pkg.contributors || null };
    record.licenseFile = typeof pkg.license === 'string' ? pkg.license.match(/^SEE LICENSE IN (.+)$/i)?.[1] : null;
  } else {
    const bytes = source.readFile('Cargo.toml');
    if (!bytes) return false;
    const section = packageSection(bytes.toString('utf8'));
    if (tomlString(section, 'name') !== record.name || tomlString(section, 'version') !== record.version) return false;
    record.license = tomlString(section, 'license');
    record.repository = tomlString(section, 'repository');
    record.licenseFile = tomlString(section, 'license-file');
  }
  return true;
}
async function collect(record) {
  let source = null;
  let sourceKind = null;
  const cached = cachedSource(record);
  try {
    if (record.ecosystem === 'npm') {
      const local = path.join(root, record.location);
      if (exists(path.join(local, 'package.json'))) {
        source = collectLocal(local, 'npm');
        if (!metadataFromSource(record, source)) {
          record.warnings.push('Installed package name/version does not match lock; source ignored');
          source = null;
        } else sourceKind = 'local-node_modules';
      }
    } else if (record.source === 'registry+https://github.com/rust-lang/crates.io-index') {
      for (const registry of sourceRegistries) {
        // A different custom registry can contain a package with the same name.
        if (!path.basename(registry).startsWith('index.crates.io-')) continue;
        const local = path.join(registry, `${record.name}-${record.version}`);
        if (exists(path.join(local, 'Cargo.toml'))) {
          source = collectLocal(local, 'cargo');
          if (metadataFromSource(record, source)) { sourceKind = 'local-cargo-registry'; break; }
          source = null;
        }
      }
      if (!source) {
        for (const registry of cacheRegistries) {
          if (!path.basename(registry).startsWith('index.crates.io-')) continue;
          const archive = path.join(registry, `${record.name}-${record.version}.crate`);
          if (exists(archive)) {
            const bytes = fs.readFileSync(archive);
            if (hash(bytes) !== record.checksum) throw new Error('Local crate archive checksum mismatch');
            source = tarFiles(bytes);
            sourceKind = 'checksum-verified-cargo-cache';
            break;
          }
        }
      }
    }
    if (!source && cached) { source = cached; sourceKind = cached.cachedMetadata.sourceKind; }
    if (!source && download && record.archiveUrl) {
      const bytes = await fetchBytes(record.archiveUrl);
      if (record.ecosystem === 'npm') checkNpmIntegrity(bytes, record.integrity);
      else if (hash(bytes) !== record.checksum) throw new Error('Downloaded crate archive checksum mismatch');
      source = tarFiles(bytes);
      sourceKind = 'checksum-verified-download';
    }
    if (!source) {
      record.missing.push(`SOURCE_NOT_FOUND: ${record.source || record.location}; expected ${record.name}@${record.version}`);
      record.missing.push('LICENSE_TEXT_NOT_FOUND');
    } else {
      if (!metadataFromSource(record, source)) throw new Error('Source manifest identity does not match lock');
      const selected = new Map(selectedFiles(source));
      if (record.licenseFile) {
        const bytes = source.readFile(record.licenseFile);
        if (bytes) selected.set(record.licenseFile, bytes);
        else record.missing.push(`DECLARED_LICENSE_FILE_NOT_FOUND: ${record.licenseFile}`);
      }
      // Bundled SQLite's public-domain dedication is in sqlite3.c rather than
      // a LICENSE file; preserve its real comment, including author/dedication.
      if (record.ecosystem === 'cargo' && record.name === 'libsqlite3-sys') {
        const evidence = textEvidence(source, 'sqlite3/sqlite3.c');
        if (evidence) selected.set('sqlite3/sqlite3.c.initial-comment.txt', evidence);
        else record.missing.push('BUNDLED_SQLITE_DEDICATION_NOT_FOUND: sqlite3/sqlite3.c');
      }
      if (record.ecosystem === 'cargo' && record.name === 'selectors') {
        const evidence = textEvidence(source, 'lib.rs');
        if (evidence) selected.set('lib.rs.initial-comment.txt', evidence);
        record.missing.push('FULL_MPL_LICENSE_TEXT_NOT_FOUND: exact crate contains MPL source headers; pinned upstream tree contains no selectors MPL license file');
      }
      if (record.ecosystem === 'npm' && record.name === 'khroma' && !record.license && selected.has('license')) {
        record.licenseEvidenceNote = 'package.json has no license declaration; original package-root license file explicitly says The MIT License (MIT). No metadata declaration inferred.';
      }
      if (!selected.size && cached) {
        for (const entry of cached.cachedMetadata.files.filter(entry => entry.kind === 'license')) selected.set(entry.sourcePath, cached.readFile(entry.sourcePath));
        record.upstreamSources = cached.cachedMetadata.upstreamSources || [];
      }
      if (!selected.size && download) {
        for (const entry of await upstreamLicense(record, source)) selected.set(...entry);
      }
      if (!selected.size) record.missing.push('LICENSE_TEXT_NOT_FOUND: source contains no located license/notice/copyright file');
      const metadataFiles = new Map();
      for (const name of [record.ecosystem === 'npm' ? 'package.json' : 'Cargo.toml', '.cargo_vcs_info.json']) {
        const bytes = source.readFile(name);
        if (bytes) metadataFiles.set(name, bytes);
      }
      for (const [name, bytes] of [...metadataFiles, ...selected]) {
        if (!bytes || name.split('/').some(part => part === '..') || path.isAbsolute(name) || name.includes('\\')) {
          record.missing.push(`UNSAFE_OR_UNAVAILABLE_LICENSE_PATH: ${name}`);
          continue;
        }
        const relative = `texts/${record.id}/${name}`;
        saveBytes(relative, bytes);
        const evidenceSourcePath = name.endsWith('.initial-comment.txt') ? name.slice(0, -'.initial-comment.txt'.length) : null;
        const original = evidenceSourcePath ? source.readFile(evidenceSourcePath) : null;
        record.files.push({ sourcePath: name, path: relative, sha256: hash(bytes), bytes: bytes.length, kind: selected.has(name) ? 'license' : 'metadata', ...(evidenceSourcePath ? { evidenceSourcePath, evidenceSourceSha256: original ? hash(original) : cached?.cachedMetadata.files.find(file => file.sourcePath === name)?.evidenceSourceSha256 || null, extraction: 'first legal block comment, verbatim plus terminal newline' } : {}) });
      }
      record.sourceKind = sourceKind;
      if (source.cachedMetadata) record.upstreamSources = source.cachedMetadata.upstreamSources || record.upstreamSources;
    }
  } catch (error) {
    record.missing.push(`COLLECTION_ERROR: ${error.message}`);
  }
  if (!record.license) record.missing.push('LICENSE_DECLARATION_NOT_FOUND');
  const metadata = JSON.stringify(record, null, 2) + '\n';
  saveBytes(`metadata/${record.id}.json`, Buffer.from(metadata));
  return record;
}

async function main() {
  fs.mkdirSync(out, { recursive: true });
  for (const [location, pkg] of Object.entries(npmLock.packages).sort(([a], [b]) => a.localeCompare(b, 'en'))) {
    if (!location || pkg.link) continue;
    const name = pkg.name || location.split('node_modules/').pop();
    records.push({
      id: `npm-${safe(name)}-${safe(pkg.version)}-${hash(Buffer.from(location)).slice(0, 8)}`,
      ecosystem: 'npm', name, version: pkg.version, location,
      scope: pkg.dev ? 'build-tool-only-superset' : 'core-and-pro-renderer-runtime-superset',
      source: pkg.resolved || null, archiveUrl: pkg.resolved?.startsWith('https://registry.npmjs.org/') ? pkg.resolved : null,
      integrity: pkg.integrity || null, lockIdentity: pkg.integrity || `${location}@${pkg.version}`,
      license: typeof pkg.license === 'string' ? pkg.license : null,
      files: [], missing: [], warnings: [], upstreamSources: []
    });
  }
  const firstParty = [];
  for (const pkg of cargoPackages) {
    if (!pkg.source && [appName, 'hupomnema-pro', 'select2ai-tauri'].includes(pkg.name)) { firstParty.push(`${pkg.name}@${pkg.version}`); continue; }
    records.push({
      id: `cargo-${safe(pkg.name)}-${safe(pkg.version)}-${hash(Buffer.from(pkg.source || 'path')).slice(0, 8)}`,
      ecosystem: 'cargo', ...pkg,
      // Private/path sources are never read or exported; only identity hashes remain.
      source: pkg.source === 'registry+https://github.com/rust-lang/crates.io-index' ? pkg.source : pkg.source ? `nonpublic-source-sha256:${hash(Buffer.from(pkg.source))}` : null,
      scope: pkg.lockInputs.includes('src-tauri/Cargo.lock') ? 'core-cargo-lock-superset-unresolved-features' : 'extra-pro-cargo-lock-superset-unresolved-features',
      archiveUrl: pkg.source === 'registry+https://github.com/rust-lang/crates.io-index' ? `https://static.crates.io/crates/${pkg.name}/${pkg.name}-${pkg.version}.crate` : null,
      lockIdentity: `${pkg.source === 'registry+https://github.com/rust-lang/crates.io-index' ? pkg.source : 'source-sha256:' + hash(Buffer.from(pkg.source || 'path'))}#${pkg.checksum || pkg.version}`,
      license: null, files: [], missing: [], warnings: [], upstreamSources: []
    });
  }
  await pool(records, collect);
  const changed = inputs.filter(file => hash(fs.readFileSync(inputPaths[file])) !== inputHashes[file]);
  const missing = records.filter(record => record.missing.length).map(record => ({ id: record.id, name: record.name, version: record.version, scope: record.scope, distributionClass: distributionClass(record), source: record.source, archiveUrl: record.archiveUrl, missing: record.missing }));
  const summary = {
    schemaVersion: 1, generator: 'scripts/collect-third-party-notices.cjs',
    generatedAt: new Date().toISOString(), inputHashes, inputsChangedDuringCollection: changed,
    firstPartyExcluded: firstParty,
    scope: {
      core: 'Production npm entries are the core/pro renderer dependency superset. Cargo entries are the full lockfile superset, not a resolved core feature graph.',
      pro: extraLockPath ? 'Optional extra Pro Cargo.lock is included as a deduplicated superset; provenance is basename/SHA-256 only. Private sources and first-party source are not exported. OCR runtimes/models have separate packaged notices.' : 'No extra Pro lockfile supplied: only public core Cargo.lock is covered. Use --extra-cargo-lock=<absolute path> for a local Pro superset. OCR runtimes/models have separate packaged notices.',
      buildOnly: 'npm dev entries are identified separately. Cargo build/dev/target-only entries remain in the conservative lockfile superset.',
      excluded: 'Windows-provided system WebView2 runtime is not included here. Rust WebView2 binding crates ARE included. This is not a license grant for Microsoft runtimes.'
    },
    counts: { npm: records.filter(r => r.ecosystem === 'npm').length, cargo: records.filter(r => r.ecosystem === 'cargo').length, licenseFiles: records.reduce((sum, r) => sum + r.files.filter(f => f.kind === 'license').length, 0), packagesWithMissing: missing.length },
    missing, records
  };
  saveBytes('manifest.json', Buffer.from(JSON.stringify(summary, null, 2) + '\n'));
  saveBytes('missing.json', Buffer.from(JSON.stringify({ inputHashes, inputsChangedDuringCollection: changed, missing }, null, 2) + '\n'));
  const lines = [
    'Select2AI - THIRD-PARTY NOTICES',
    '=============================',
    '',
    'Generated from the exact lockfile snapshots identified below.',
    'Regenerate: node scripts/collect-third-party-notices.cjs --download',
    'Offline refresh: node scripts/collect-third-party-notices.cjs',
    'Add --strict to fail collection when missing items remain. Optional local Pro superset: --extra-cargo-lock=<absolute path> (only basename/hash exported).',
    '',
    ...inputs.map(file => `SHA-256 ${file}: ${inputHashes[file]}`),
    `Input files changed during collection: ${changed.length ? changed.join(', ') + ' (REGENERATE BEFORE PACKAGING)' : 'none'}`,
    '',
    'SCOPE / CORE AND PRO',
    summary.scope.core, summary.scope.pro, summary.scope.buildOnly, summary.scope.excluded,
    'Actual enabled Rust dependencies depend on the final build lockfile, target, feature set and capabilities.',
    'No exact core/pro Rust dependency attribution is claimed until that feature graph is resolved.',
    'Including a component in this superset does not assert that it is linked into either edition.',
    `First-party components excluded: ${firstParty.join(', ') || '(none detected)'}. Public core Apache-2.0 and private assembly terms are separate; this notice grants no private-source license.`,
    '',
    'LICENSE EVIDENCE AND LIMITATIONS',
    'License expressions below are copied from package/crate metadata; they are not replaced with an assumed MIT license.',
    'Original copyright, attribution and notice wording is retained in the referenced byte-for-byte files.',
    'All located named license/notice/copyright files, including nested vendored notices, are copied.',
    'Manifest metadata is retained for provenance. A metadata license expression alone is not a full license text.',
    'Commit-pinned upstream fallbacks, when used, are identified per record. Downloaded archives are verified against lockfile integrity/checksums.',
    'Local installed sources are identified as local evidence; this collector does not audit modifications to their complete source trees.',
    'Source-file headers are limited to explicitly recorded SQLite/selectors evidence; a source header alone is not a substitute for a missing full license.',
    'This collection is not a legal compliance guarantee, an SPDX expression evaluator, a source-offer fulfillment, or proof that all distribution obligations are satisfied.',
    'Inspect missing.json and the final build configuration before redistribution, especially copyleft, font and bundled-native components.',
    '',
    `PACKAGES: npm=${summary.counts.npm}, cargo=${summary.counts.cargo}; license/notice files=${summary.counts.licenseFiles}; packages with missing evidence=${missing.length}`,
    '',
    'MISSING EVIDENCE',
    ...(missing.length ? missing.flatMap(item => [`${item.id} [${item.scope}; ${item.distributionClass}]`, `  Source: ${item.source || '(no remote source in lock)'}`, ...item.missing.map(value => `  ${value}`)]) : ['None reported by the collector. See limitations above.']),
    '',
    'COMPONENT INVENTORY',
    'Package paths below are relative to third-party-licenses/. Include that entire directory with this notice.',
    ''
  ];
  for (const record of records) {
    lines.push(`${record.ecosystem}: ${record.name}@${record.version}`, `  Scope: ${record.scope}`, `  Declared license: ${record.license || 'MISSING (not inferred)'}`, `  Source: ${record.source || '(local/path source)'}`, `  Evidence: ${record.sourceKind || 'MISSING'}`);
    if (record.repository) lines.push(`  Repository: ${record.repository}`);
    if (record.licenseEvidenceNote) lines.push(`  License evidence note: ${record.licenseEvidenceNote}`);
    for (const file of record.files.filter(file => file.kind === 'license')) lines.push(`  License/notice: ${file.path} [SHA-256 ${file.sha256}]`);
    for (const upstream of record.upstreamSources) lines.push(`  Upstream evidence: ${upstream.file} <- ${upstream.url}`);
    for (const item of record.missing) lines.push(`  MISSING: ${item}`);
    for (const warning of record.warnings) lines.push(`  WARNING: ${warning}`);
    lines.push('');
  }
  // Full originals live in the adjacent directory, avoiding lossy concatenation of
  // binary license documents and preserving the upstream directory structure.
  fs.writeFileSync(path.join(root, 'THIRD-PARTY-NOTICES.txt'), lines.join('\n'));
  console.log(JSON.stringify({ ...summary.counts, inputHashes, inputsChangedDuringCollection: changed, missingReport: 'third-party-licenses/missing.json' }, null, 2));
  // Do not remove prior files: concurrent packaging may be reading them. Only
  // manifest-referenced records are authoritative for the current snapshot.
  if (changed.length || (args.has('--strict') && missing.length)) process.exitCode = 1;
}
main().catch(error => { console.error(`License collection failed: ${error.message}`); process.exitCode = 1; });
