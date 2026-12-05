// Verify an actual local package, never launch against live app data.
// node tests/test-portable-package.cjs <zip> [--edition core|pro] [--exe path]
//   [--core-source path] [--pro-source path] [--version-config path]
//   [--frontend-metadata path] [--ocr-manifest path] [--ocr-runtime path]
//   [--pro-license path] [--exercise-script] [--ui (local Pro only)]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const provenance = require('../scripts/source-provenance.cjs');
const args = process.argv.slice(2);
const optionNames = new Set(['--edition', '--exe', '--core-source', '--pro-source', '--version-config', '--frontend-metadata', '--ocr-manifest', '--ocr-runtime', '--pro-license', '--receipt']);
const options = {};
for (let i = 1; i < args.length; i++) {
  if (optionNames.has(args[i])) { assert.ok(args[i + 1] && !args[i + 1].startsWith('--'), 'Missing value: ' + args[i]); options[args[i]] = args[++i]; }
  else assert.ok(['--exercise-script', '--ui'].includes(args[i]), 'Unknown option: ' + args[i]);
}
assert.ok(args[0] && args[0].endsWith('.zip'), 'Provide a portable ZIP path');
const zip = path.resolve(args[0]);
const edition = options['--edition'] || 'core';
assert.ok(['core', 'pro'].includes(edition));
if (args.includes('--ui')) assert.equal(edition, 'pro', '--ui runs existing Pro OCR acceptance only; core UI acceptance is a separate suite');
const coreRoot = path.resolve(options['--core-source'] || root);
const assemblyRoot = edition === 'pro' ? path.resolve(options['--pro-source'] || '') : coreRoot;
if (edition === 'pro') assert.ok(options['--pro-source'], 'Private Pro source must be explicit');
const versionConfig = path.resolve(options['--version-config'] || path.join(assemblyRoot, 'src-tauri/tauri.conf.json'));
const expectedExe = path.resolve(options['--exe'] || path.join(assemblyRoot, 'src-tauri/target/release', edition==='pro'?'hupomnema-pro.exe':'select2ai-tauri.exe'));
const metadataPath = path.resolve(options['--frontend-metadata'] || path.join(assemblyRoot, 'dist/build-variant.json'));
const version = JSON.parse(fs.readFileSync(versionConfig, 'utf8').replace(/^\uFEFF/, '')).version;
const productName = edition === 'core' ? 's2ai' : 'Hupomnema';
const executableName = `${productName}.exe`;
const name = `${productName}-${version}-windows-x64-portable`;
assert.equal(path.basename(zip), name + '.zip');
const scratch = path.resolve(process.env.TAURI_TEST_SCRATCH_ROOT || process.env.TAURI_TEST_ARTIFACT_DIR || path.join(root, '.amp/in'));
fs.mkdirSync(scratch, { recursive: true });
const temp = fs.mkdtempSync(path.join(scratch, 'package-verify-'));
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const json = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const quote = value => "'" + value.replaceAll("'", "''") + "'";
const powershell = process.env.POWERSHELL_EXE || 'powershell.exe';
const safePath = value => typeof value === 'string' && /^[A-Za-z0-9_+.-]+(?:\/[A-Za-z0-9_+.-]+)*$/.test(value) && !value.split('/').some(part => part === '.' || part === '..');
const walk = directory => fs.readdirSync(directory, { recursive: true }).filter(file => fs.statSync(path.join(directory, file)).isFile()).map(file => file.replaceAll('\\', '/'));
function markers(buffer, expression) { return [...new Set([...buffer.toString('latin1').matchAll(expression)].map(match => match[1]))]; }
function sourceHash(directory) { return provenance.sourceSnapshot(directory).sourceSha256; }
try {
  const checksum = fs.readFileSync(path.join(path.dirname(zip), name + '.sha256'), 'utf8').trim().split(/\s+/);
  assert.deepEqual(checksum, [sha(zip), name + '.zip'], 'ZIP checksum and filename match');
  const extraction = path.join(temp, 'extracted');
  const script = 'Add-Type -AssemblyName System.IO.Compression.FileSystem;[IO.Compression.ZipFile]::ExtractToDirectory(' + quote(zip) + ',' + quote(extraction) + ')';
  execFileSync(powershell, ['-NoProfile', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { stdio: 'inherit' });
  assert.deepEqual(fs.readdirSync(extraction), [name], 'Exactly one package root');
  const pkg = path.join(extraction, name), exe = path.join(pkg, executableName);
  const build = json(path.join(pkg, 'BUILD.json'));
  assert.equal(build.schemaVersion, 2); assert.equal(build.version, version); assert.equal(build.edition, edition);
  assert.equal(build.productName, productName); assert.equal(build.identity.productName, productName);
  assert.equal(build.configuration, 'release (unsigned)');
  assert.deepEqual(build.executable, { path: executableName, sha256: sha(exe) });
  assert.equal(sha(exe), sha(expectedExe), 'Packaged EXE equals the specified tested build');
  const verified = provenance.verifyBinary({coreRoot, assemblyRoot, edition, buildProfile:'release', development:false, exe, frontendManifestPath:metadataPath});
  assert.deepEqual(build.identity, verified.identity, 'BUILD identity is from the actual packaged executable, checked against current source');
  assert.deepEqual(build.provenance, {schemaVersion:2, verification:'actual-executable-build-info-and-current-source', exeSha256:sha(exe)});
  assert.equal(build.identity.coreSourceSha256, build.core.sourceSha256);
  assert.equal(build.identity.assemblySourceSha256, edition === 'pro' ? build.pro.sourceSha256 : build.core.sourceSha256);
  assert.equal(build.identity.productVersion, version); assert.equal(build.identity.buildProfile, 'release'); assert.equal(build.identity.development, false);
  if (options['--receipt']) provenance.verifyReceipt({coreRoot, assemblyRoot, edition, buildProfile:'release', development:false, exe, frontendManifestPath:metadataPath, receiptPath:path.resolve(options['--receipt'])});
  assert.equal(build.versionConfigSha256, sha(versionConfig));
  for (const [source, directory] of [[build.core, coreRoot], ...(edition === 'pro' ? [[build.pro, assemblyRoot]] : [])]) {
    assert.equal(typeof source.dirty, 'boolean');
    const head = spawnSync('git', ['-C', directory, 'rev-parse', '--verify', '--quiet', 'HEAD'], { encoding: 'utf8' });
    if (head.error) throw head.error;
    if (source.revision === null) {
      assert.notEqual(head.status, 0, 'Null revision requires git rev-parse HEAD to fail');
      assert.equal(source.dirty, true, 'An unborn repository is always dirty');
      const branch = execFileSync('git', ['-C', directory, 'symbolic-ref', '--quiet', 'HEAD'], { encoding: 'utf8' }).trim();
      assert.match(branch, /^refs\/heads\//, 'Missing HEAD is an unborn branch, not corrupt or detached HEAD');
      const ref = spawnSync('git', ['-C', directory, 'show-ref', '--verify', '--quiet', branch]);
      if (ref.error) throw ref.error;
      assert.equal(ref.status, 1, 'Unborn branch has no commit ref');
    } else {
      assert.match(source.revision, /^[a-f0-9]{40,64}$/);
      assert.equal(head.status, 0, 'Committed source HEAD resolves');
      assert.equal(source.revision, head.stdout.trim(), 'Source revision is real');
      const changes = execFileSync('git', ['--no-optional-locks', '-C', directory, 'status', '--porcelain', '--untracked-files=normal'], { encoding: 'utf8' });
      assert.equal(source.dirty, Boolean(changes), 'Dirty flag reflects the actual working tree');
    }
    assert.equal(source.sourceHashAlgorithm, 'sorted-path-sha256-v1');
    assert.match(source.sourceSha256, /^[a-f0-9]{64}$/);
    assert.equal(source.sourcePolicy, provenance.POLICY); assert.deepEqual(source.excludedGeneratedPaths, provenance.EXCLUDED);
    assert.equal(source.sourceSha256, sourceHash(directory), 'Source hash binds actual tracked and untracked nonignored working-tree file contents');
    assert.match(source.sourceScope, /working-tree files, not a committed revision/);
  }
  if (edition === 'core') assert.equal(build.pro, null);
  const binary = fs.readFileSync(exe);
  assert.deepEqual(markers(binary, /SELECT2AI_EDITION_(CORE|PRO)/g), [edition.toUpperCase()], 'Actual EXE edition');
  assert.equal(build.frontend.variant, edition);
  assert.equal(build.frontend.metadataPath, 'frontend-build-variant.json');
  const packagedMetadata = path.join(pkg, build.frontend.metadataPath);
  assert.equal(sha(packagedMetadata), build.frontend.metadataSha256);
  assert.equal(sha(packagedMetadata), sha(metadataPath), 'Packaged frontend manifest is the actual source build manifest');
  assert.deepEqual(markers(binary, /SELECT2AI_FRONTEND_SHA256_([a-f0-9]{64})/g), [sha(packagedMetadata)], 'EXE binds exact frontend manifest');
  const frontend = json(packagedMetadata);
  assert.deepEqual(build.frontend.metadata, frontend);
  assert.equal(frontend.schemaVersion, 1); assert.equal(frontend.edition, edition);
  assert.equal(frontend.productName, productName);
  assert.deepEqual(frontend.features, edition === 'core' ? [] : ['pro']);
  assert.deepEqual(build.features, frontend.features); assert.equal(build.featuresScope, 'frontend');
  const featureMarkers = markers(binary, /SELECT2AI_FEATURES_([a-z0-9,-]*)_END/g);
  assert.equal(featureMarkers.length, 1);
  assert.deepEqual(build.cargoFeatures, featureMarkers[0].split(',').filter(Boolean), 'Actual Rust features are recorded');
  if (edition === 'core') assert.deepEqual(build.cargoFeatures, []);
  else assert.deepEqual(build.cargoFeatures, ['local-agents', 'hermes', 'obsidian', 'ocr']);
  const assetPaths = new Set();
  assert.ok(frontend.assets.length > 0);
  for (const asset of frontend.assets) {
    assert.ok(safePath(asset.path) && !assetPaths.has(asset.path), 'Safe unique frontend asset');
    assetPaths.add(asset.path); assert.match(asset.sha256, /^[a-f0-9]{64}$/);
    assert.equal(sha(path.join(path.dirname(metadataPath), asset.path)), asset.sha256, 'Recorded frontend asset ' + asset.path);
  }
  const allowed = new Set([executableName, 'portable.ini', 'README.md', 'README_core.md', 'BUILD.json', 'frontend-build-variant.json', 'extension/manifest.json', 'extension/background.js', 'extension/content.js']);
  assert.ok(Array.isArray(build.licenses) && build.licenses.length > 2);
  for (const license of build.licenses) {
    assert.ok(safePath(license.path) && !allowed.has(license.path), 'Unique safe license path');
    assert.ok(['LICENSE', 'THIRD-PARTY-NOTICES.txt', ...(edition === 'pro' ? ['PRO-LICENSE.txt'] : [])].includes(license.path) || license.path.startsWith('third-party-licenses/'), 'Legal-file allowlist');
    allowed.add(license.path); assert.equal(sha(path.join(pkg, license.path)), license.sha256);
  }
  for (const file of ['LICENSE', 'THIRD-PARTY-NOTICES.txt']) assert.ok(allowed.has(file), 'Required legal text ' + file);
  assert.equal(sha(path.join(pkg, 'LICENSE')), sha(path.join(coreRoot, 'LICENSE')));
  assert.ok([...allowed].some(file => file.startsWith('third-party-licenses/')));
  assert.equal(fs.readFileSync(path.join(pkg, 'portable.ini'), 'utf8').trim(), '[portable]');
  const readme = fs.readFileSync(path.join(pkg, 'README.md'), 'utf8');
  assert.ok(readme.includes('Version: ' + version) && readme.includes('API provider') && readme.includes('extension'));
  assert.ok(readme.includes(`run ${executableName}.`), 'Package guide names the actual product executable');
  assert.ok(readme.includes('README_core.md'), 'Package entry guide links detailed instructions');
  assert.equal(sha(path.join(pkg, 'README_core.md')), sha(path.join(coreRoot, 'README_core.md')), 'Both editions ship the exact current usage guide');
  assert.ok(!readme.includes('implementation/') && !readme.includes('＋ 添加摘录动作'), 'No wholesale Pro docs copied');
  let ocrManifest = null;
  const runtime = path.join(pkg, 'ocr-runtime');
  const pinned = path.resolve(options['--ocr-manifest'] || path.join(assemblyRoot, 'scripts/prepare-ocr-runtime.manifest.json'));
  if (edition === 'core') {
    assert.equal(build.ocr, null); assert.ok(!fs.existsSync(runtime)); assert.ok(!fs.existsSync(path.join(pkg, 'PRO-LICENSE.txt')));
    assert.ok(!readme.includes('obsidian') && !readme.includes('screenshot'), 'Core guide contains ordinary usage only');
  } else {
    assert.ok(allowed.has('PRO-LICENSE.txt'));
    const manifestFile = path.join(runtime, 'manifest.json');
    assert.equal(sha(manifestFile), sha(pinned), 'OCR manifest is source-pinned');
    assert.equal(build.ocr.manifestSha256, sha(pinned));
    ocrManifest = json(manifestFile);
    assert.equal(ocrManifest.schemaVersion, 1); assert.equal(ocrManifest.engine, 'tesseract-5.2.0'); assert.equal(ocrManifest.architecture, 'x86_64');
    const runtimeFiles = new Set(['manifest.json']);
    for (const entry of ocrManifest.files) {
      assert.ok(safePath(entry.path) && !runtimeFiles.has(entry.path)); assert.match(entry.sha256, /^[a-f0-9]{64}$/);
      runtimeFiles.add(entry.path); assert.equal(sha(path.join(runtime, entry.path)), entry.sha256, 'Pinned OCR file ' + entry.path);
      if (typeof entry.content === 'string') assert.equal(fs.readFileSync(path.join(runtime, entry.path), 'utf8'), entry.content);
      else assert.ok(ocrManifest.sources.some(source => source.id === entry.source), 'Runtime source provenance');
    }
    for (const file of ['tesseract50.dll', 'leptonica-1.82.0.dll', 'msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll', 'tessdata/eng.traineddata', 'tessdata/chi_sim.traineddata', 'THIRD-PARTY-NOTICES.txt']) assert.ok(runtimeFiles.has(file));
    assert.ok([...runtimeFiles].some(file => file.startsWith('licenses/')));
    assert.deepEqual(walk(runtime).sort(), [...runtimeFiles].sort(), 'Only pinned OCR files');
    assert.equal(build.ocr.files, runtimeFiles.size);
    for (const file of runtimeFiles) allowed.add('ocr-runtime/' + file);
  }
  const files = walk(pkg);
  assert.deepEqual(files.sort(), [...allowed].sort(), 'Exact package allowlist excludes Pro docs, user data and source trees');
  assert.ok(!files.some(file => /(?:^|\/)(?:data|node_modules|src-tauri|\.amp|webview|sessions|history|credentials)(?:\/|$)/i.test(file)));
  assert.ok(!files.some(file => /\.(?:db|sqlite|sqlite3|dpapi|log)(?:-(?:wal|shm))?$/i.test(file) || /(?:^|\/)(?:config(?:\.backup-[^.]+)?\.json|token\.[^/]+|sessions?\.json)$/i.test(file)));
  if (args.includes('--exercise-script')) {
    const scriptArgs = ['-NoProfile', '-File', path.join(root, 'scripts/package-portable.ps1'), '-Edition', edition, '-CoreSourceDirectory', coreRoot, '-ExePath', expectedExe, '-VersionConfigPath', versionConfig, '-FrontendMetadataPath', metadataPath];
    if (options['--receipt']) scriptArgs.push('-ReceiptPath', path.resolve(options['--receipt']));
    if (edition === 'pro') scriptArgs.push('-ProSourceDirectory', assemblyRoot, '-OcrManifestPath', pinned, '-OcrRuntimeDirectory', path.resolve(options['--ocr-runtime'] || path.join(assemblyRoot, '.amp/in/ocr-runtime')), '-ProLicensePath', path.resolve(options['--pro-license'] || path.join(assemblyRoot, 'LICENSE')));
    function rejects(label, additions, expression) {
      const output = path.join(temp, 'rejected-' + label);
      const invocation = [...scriptArgs];
      for (let i = 0; i < additions.length; i += 2) {
        const found = invocation.indexOf(additions[i]);
        if (found >= 0) invocation.splice(found, 2);
        invocation.push(additions[i], additions[i + 1]);
      }
      const result = spawnSync(powershell, [...invocation, '-OutputDirectory', output], { encoding: 'utf8', timeout: 60000 });
      if (result.error) throw result.error;
      assert.notEqual(result.status, 0, label + ' must fail');
      assert.match(result.stdout + result.stderr, expression, label + ' fails for the expected reason');
      assert.ok(!fs.existsSync(output), label + ' creates no output');
    }
    const before = sha(zip);
    const existing = spawnSync(powershell, [...scriptArgs, '-OutputDirectory', path.dirname(zip)], { encoding: 'utf8', timeout: 60000 });
    assert.notEqual(existing.status, 0); assert.match(existing.stdout + existing.stderr, /Output already exists/); assert.equal(sha(zip), before, 'Existing package is never overwritten');
    rejects('revision-mismatch', ['-CoreRevision', '0'.repeat(40)], /Source revision does not match/);
    if (edition === 'pro') rejects('pro-revision-mismatch', ['-ProRevision', '0'.repeat(40)], /Source revision does not match/);
    const wrongEdition = path.join(temp, 'wrong-edition.json');
    fs.writeFileSync(wrongEdition, JSON.stringify({ ...frontend, edition: edition === 'core' ? 'pro' : 'core' }));
    rejects('frontend-edition', ['-FrontendMetadataPath', wrongEdition], /Frontend build edition does not match/);
    const broken = structuredClone(frontend); broken.assets[0].sha256 = '0'.repeat(64);
    // Use a copied manifest beside its real assets so rejection is about hash, not missing files.
    const assetsCopy = path.join(temp, 'assets'); fs.cpSync(path.dirname(metadataPath), assetsCopy, { recursive: true });
    fs.writeFileSync(path.join(assetsCopy, 'build-variant.json'), JSON.stringify(broken));
    rejects('frontend-asset-hash', ['-FrontendMetadataPath', path.join(assetsCopy, 'build-variant.json')], /Frontend asset changed after build/);
    fs.writeFileSync(path.join(assetsCopy, 'build-variant.json'), JSON.stringify(frontend, null, 4) + '\n');
    rejects('executable-frontend-binding', ['-FrontendMetadataPath', path.join(assetsCopy, 'build-variant.json')], /Executable does not embed this frontend build manifest hash/);
    const changedExe = path.join(temp, 'wrong-edition.exe');
    const changed = Buffer.from(binary), from = Buffer.from('SELECT2AI_EDITION_' + edition.toUpperCase());
    let markerIndex = changed.indexOf(from); assert.ok(markerIndex >= 0);
    while (markerIndex >= 0) { changed[markerIndex + from.length - 1] = 88; markerIndex = changed.indexOf(from, markerIndex + from.length); }
    fs.writeFileSync(changedExe, changed);
    rejects('executable-edition', ['-ExePath', changedExe], /Executable edition marker does not match/);
    const staleIdentity = {...build.identity, coreSourceSha256:'0'.repeat(64)};
    const oldMarker = Buffer.from('SELECT2AI_BUILD_IDENTITY_V2_' + Buffer.from(JSON.stringify(build.identity)).toString('hex') + '_END');
    const staleMarker = Buffer.from('SELECT2AI_BUILD_IDENTITY_V2_' + Buffer.from(JSON.stringify(staleIdentity)).toString('hex') + '_END');
    assert.equal(staleMarker.length, oldMarker.length);
    const staleBinary = Buffer.from(binary); let identityOffset = staleBinary.indexOf(oldMarker); assert.ok(identityOffset >= 0);
    while (identityOffset >= 0) { staleMarker.copy(staleBinary, identityOffset); identityOffset = staleBinary.indexOf(oldMarker, identityOffset + oldMarker.length); }
    const staleExe = path.join(temp, 'stale-source.exe'); fs.writeFileSync(staleExe, staleBinary);
    rejects('stale-executable-source', ['-ExePath', staleExe], /source|identity|metadata|build-info|receipt/i);
    if (options['--receipt']) {
      const tamperedReceipt = path.join(temp, 'tampered-receipt.json');
      fs.writeFileSync(tamperedReceipt, JSON.stringify({...json(path.resolve(options['--receipt'])), exeSha256:'0'.repeat(64)}));
      rejects('receipt-tampering', ['-ReceiptPath', tamperedReceipt], /receipt/i);
    }
    if (edition === 'core') rejects('core-ocr-input', ['-OcrRuntimeDirectory', path.join(temp, 'unused')], /Core packaging does not accept/);
    else {
      const changedManifest = path.join(temp, 'wrong-ocr-manifest.json');
      fs.writeFileSync(changedManifest, fs.readFileSync(pinned, 'utf8') + '\n');
      rejects('ocr-pin', ['-OcrManifestPath', changedManifest], /OCR manifest differs/);
    }
  }
  if (args.includes('--ui')) {
    for (const [suite, timeout] of [['test-obsidian-ui.cjs', 120000], ['test-screenshot-ui.cjs', 240000]]) {
      const result = spawnSync(process.execPath, [path.join(__dirname, suite)], { cwd: root, env: { ...process.env, TAURI_TEST_EXE: exe, TAURI_TEST_OCR_RUNTIME: runtime }, stdio: 'inherit', timeout });
      if (result.error) throw result.error;
      assert.equal(result.status, 0, 'Extracted Pro executable passes ' + suite);
    }
  }
  const report = { passed: true, edition, version, zip, zipSha256: sha(zip), exeSha256: sha(exe), bytes: fs.statSync(zip).size, frontendMetadataSha256: build.frontend.metadataSha256, ocrPinnedHashes: edition === 'pro', ocrRuntimeFiles: ocrManifest?.files.length || 0, noUserData: true, negativeCases: args.includes('--exercise-script'), uiAcceptance: args.includes('--ui') };
  console.log('PASS: portable package identity, edition, frontend binding, legal texts, allowed payload and provenance.');
  console.log(JSON.stringify(report, null, 2));
} finally { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 }); }
