// Verify a locally produced portable ZIP without using any real app data.
// node tests/test-portable-package.cjs <zip> [--ui]
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {execFileSync,spawnSync}=require('node:child_process');
const root=path.resolve(__dirname,'..');
const zip=path.resolve(process.argv[2] || '');
assert.ok(process.argv[2] && zip.endsWith('.zip'),'Provide a portable ZIP path');
const version=require('../src-tauri/tauri.conf.json').version;
const name='Select2AI-'+version+'-windows-x64-portable';
assert.equal(path.basename(zip),name+'.zip');
const scratch=path.join(root,'.amp/in');fs.mkdirSync(scratch,{recursive:true});
const temp=fs.mkdtempSync(path.join(scratch,'package-verify-'));
const sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const quote=value=>"'"+value.replaceAll("'","''")+"'";
try {
  const checksum=fs.readFileSync(path.join(path.dirname(zip),name+'.sha256'),'utf8').trim().split(/\s+/);
  assert.equal(checksum[0],sha(zip),'ZIP checksum matches');
  assert.equal(checksum[1],name+'.zip');
  const script='Add-Type -AssemblyName System.IO.Compression.FileSystem;[IO.Compression.ZipFile]::ExtractToDirectory('+quote(zip)+','+quote(temp)+')';
  execFileSync('powershell.exe',['-NoProfile','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{stdio:'inherit'});
  const pkg=path.join(temp,name),exe=path.join(pkg,'Select2AI.exe');
  for(const file of ['Select2AI.exe','portable.ini','README.md','BUILD.txt','extension/manifest.json','implementation/obsidian-stage2.md','implementation/obsidian-ai-capture.md','implementation/config-migration.md']) {
    assert.ok(fs.statSync(path.join(pkg,file)).isFile(),'Required packaged file '+file);
  }
  const runtime=path.join(pkg,'ocr-runtime');
  const pinned=path.join(root,'scripts/prepare-ocr-runtime.manifest.json');
  const manifestFile=path.join(runtime,'manifest.json');
  assert.equal(sha(manifestFile),sha(pinned),'Packaged OCR manifest is source-pinned');
  const manifest=JSON.parse(fs.readFileSync(manifestFile,'utf8'));
  assert.equal(manifest.schemaVersion,1);assert.equal(manifest.engine,'tesseract-5.2.0');assert.equal(manifest.architecture,'x86_64');
  const allowed=new Set(['manifest.json']);
  for(const entry of manifest.files) {
    assert.match(entry.path,/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/);
    assert.ok(!entry.path.split('/').some(part=>part==='.'||part==='..'),'Safe runtime relative path');
    assert.match(entry.sha256,/^[a-f0-9]{64}$/);
    assert.ok(!allowed.has(entry.path),'No duplicate runtime entries');allowed.add(entry.path);
    assert.equal(sha(path.join(runtime,entry.path)),entry.sha256,'Pinned runtime hash '+entry.path);
    if(typeof entry.content==='string')assert.equal(fs.readFileSync(path.join(runtime,entry.path),'utf8'),entry.content,'Pinned generated notice '+entry.path);
    else assert.ok(manifest.sources.some(source=>source.id===entry.source),'Runtime source provenance '+entry.path);
  }
  for(const file of ['tesseract50.dll','leptonica-1.82.0.dll','msvcp140.dll','vcruntime140.dll','vcruntime140_1.dll','tessdata/eng.traineddata','tessdata/chi_sim.traineddata','THIRD-PARTY-NOTICES.txt'])assert.ok(allowed.has(file),'Required OCR runtime file '+file);
  assert.ok([...allowed].some(file=>file.startsWith('licenses/')),'Pinned redistribution licenses are bundled');
  const actualRuntime=fs.readdirSync(runtime,{recursive:true}).filter(file=>fs.statSync(path.join(runtime,file)).isFile()).map(file=>file.replaceAll('\\','/'));
  assert.deepEqual(actualRuntime.sort(),[...allowed].sort(),'Only pinned runtime payload is packaged');
  const files=fs.readdirSync(pkg,{recursive:true});
  assert.ok(!files.some(f=>/(?:^|[\\/])(?:data|node_modules|src-tauri|\.amp|webview|sessions|history|credentials)(?:[\\/]|$)/i.test(f)),'No user data or source trees');
  assert.ok(!files.some(f=>/\.(?:db|sqlite|sqlite3|dpapi|log)(?:-(?:wal|shm))?$/i.test(f)||/(?:^|[\\/])(?:config(?:\.backup-[^.]+)?\.json|token\.[^\\/]+|sessions?\.json)$/i.test(f)),'No histories/journal/config/credentials');
  const exeHash=sha(exe);
  assert.equal(exeHash,sha(path.join(root,'src-tauri/target/release/select2ai-tauri.exe')),'Extracted EXE is the tested release build');
  const build=fs.readFileSync(path.join(pkg,'BUILD.txt'),'utf8');
  assert.ok(build.includes('Version: '+version));assert.ok(build.includes('Executable SHA256: '+exeHash));
  assert.ok(build.includes('Build configuration: release (unsigned)'));
  assert.ok(build.includes('OCR manifest SHA256: '+sha(manifestFile)),'OCR manifest provenance is explicit');
  assert.ok(build.includes('Source state:'),'Working-tree provenance is explicit');
  assert.ok(fs.readFileSync(path.join(pkg,'README.md'),'utf8').includes('＋ 添加摘录动作'));
  assert.ok(fs.readFileSync(path.join(pkg,'README.md'),'utf8').includes('Current source version: **'+version+'**'),'Packaged guide matches release version');
  if(process.argv.includes('--ui')) {
    const result=spawnSync(process.execPath,[path.join(__dirname,'test-obsidian-ui.cjs')],{
      cwd:root,env:{...process.env,TAURI_TEST_EXE:exe},stdio:'inherit',timeout:120000
    });
    if(result.error)throw result.error;
    assert.equal(result.status,0,'Extracted package EXE passes disposable WebView2/IPC acceptance');
    const screenshotResult=spawnSync(process.execPath,[path.join(__dirname,'test-screenshot-ui.cjs')],{
      cwd:root,env:{...process.env,TAURI_TEST_EXE:exe,TAURI_TEST_OCR_RUNTIME:runtime},stdio:'inherit',timeout:240000
    });
    if(screenshotResult.error)throw screenshotResult.error;
    assert.equal(screenshotResult.status,0,'Extracted package EXE passes real worker OCR and disposable screenshot WebView2/IPC acceptance');
  }
  const report={passed:true,version,zip,zipSha256:sha(zip),exeSha256:exeHash,bytes:fs.statSync(zip).size,
    ocrManifestSha256:sha(manifestFile),ocrRuntimeFiles:manifest.files.length,ocrPinnedHashes:true,
    extractedExeMatches:true,noUserData:true,uiAcceptance:process.argv.includes('--ui'),screenshotAcceptance:process.argv.includes('--ui')};
  fs.writeFileSync(path.join(path.dirname(zip),'package-verification.json'),JSON.stringify(report,null,2));
  console.log('PASS: ZIP SHA-256, extracted EXE identity, portable layout, docs/provenance and absence of user data'+(report.uiAcceptance?'; extracted EXE WebView2/IPC acceptance.':'.'));
  console.log(JSON.stringify(report,null,2));
} finally { fs.rmSync(temp,{recursive:true,force:true,maxRetries:20,retryDelay:300}); }
