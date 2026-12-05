'use strict';
// A real public-source copy/build, never an existing executable or Cargo target.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const provenance = require('./source-provenance.cjs');
const root = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const usage = 'Usage: node scripts/verify-core-boundary.cjs --allow-full-build [--output=<NEW evidence directory>]';
if (args.length === 1 && args[0] === '--help') {
  console.log(usage + '\nCreates an independent Cargo target and fully rebuilds public Core. Requires separate user approval; not a quick-build check.');
  process.exit(0);
}
assert.ok(args.length <= 2 && new Set(args).size === args.length && args.every(arg => arg === '--allow-full-build' || (arg.startsWith('--output=') && arg.length > 9)) && args.filter(arg => arg.startsWith('--output=')).length <= 1, usage);
assert.ok(args.includes('--allow-full-build'), 'Full build refused: this proof creates a fresh Cargo target. Obtain explicit user approval before passing --allow-full-build; use targeted checks with existing release artifacts for quick builds.');
const outputArg = args.find(arg => arg.startsWith('--output='));
const base = path.resolve(process.env.TAURI_TEST_ARTIFACT_DIR || path.join(root,'.amp/in'));
fs.mkdirSync(base,{recursive:true});
const output = outputArg ? path.resolve(outputArg.slice(9)) : path.join(base,'core-boundary-'+Date.now()+'-'+process.pid);
fs.mkdirSync(output); // No previous evidence may be overwritten.
const work = fs.mkdtempSync(path.join(os.tmpdir(),'s2ai-core-boundary-'));
const isolated = path.join(work,'public-core'), target = path.join(work,'cargo-target');
fs.mkdirSync(isolated); assert.equal(fs.existsSync(target),false);
const result = {passed:false,scope:'Fresh public-source copy, independent release Cargo target, actual isolated Core IPC/free MCP; registry/download cache may be shared',sourceRoot:root,isolatedRoot:isolated,target,output,steps:[],checks:[]};
const env = {...process.env};
for(const key of ['CORE_PRO_EDITION','CORE_PRO_FRONTEND_OVERLAY','CORE_PRO_DEVELOPMENT','CARGO_TARGET_DIR','CARGO_BUILD_TARGET_DIR','RUSTFLAGS','CARGO_ENCODED_RUSTFLAGS','RUSTC_WRAPPER','RUSTC_WORKSPACE_WRAPPER','TAURI_TEST_SIGNING_KEY','TAURI_TEST_EXE','TAURI_TEST_MODE','TAURI_TEST_ARTIFACT_DIR','TAURI_TEST_SCRATCH_ROOT','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'])delete env[key];
Object.assign(env,{CORE_PRO_EDITION:'core',CORE_PRO_FRONTEND_OVERLAY:path.join(work,'private-source-does-not-exist/frontend-overlay.json'),CARGO_TARGET_DIR:target,TAURI_TEST_HOTKEY:'Control+Shift+F11'});
function run(name,command,commandArgs,cwd=isolated,extra={},timeout=30*60*1000){
  const stdout=path.join(output,name+'.stdout.log'),stderr=path.join(output,name+'.stderr.log');
  const out=fs.openSync(stdout,'wx'),err=fs.openSync(stderr,'wx');
  const step={name,command,args:commandArgs,cwd,timeoutMs:timeout,stdout,stderr};result.steps.push(step);
  let child;
  try{child=spawnSync(command,commandArgs,{cwd,env:{...env,...extra},windowsHide:true,timeout,stdio:['ignore',out,err]});}
  finally{fs.closeSync(out);fs.closeSync(err);}
  step.code=child.status;step.signal=child.signal;step.passed=!child.error&&child.status===0;
  if(child.error)throw child.error;
  assert.equal(child.status,0,name+' failed; see '+stderr);
  return fs.readFileSync(stdout,'utf8');
}
function walk(directory){return fs.readdirSync(directory,{withFileTypes:true}).flatMap(entry=>{const file=path.join(directory,entry.name);assert.equal(entry.isSymbolicLink(),false,'No linked isolated inputs');return entry.isDirectory()?walk(file):[file];});}
try{
  assert.equal(process.platform,'win32','Windows/WebView2 and MSVC are required; no skip-success mode');
  const original=provenance.sourceSnapshot(root);result.source=original;
  for(const record of original.files){
    assert.doesNotMatch(record.path,/(^|\/)(?:\.git|\.amp|target|dist|node_modules|hupomnema(?:-pro)?|\.local)(\/|$)/i,'Generated/private tree must not be a public source input');
    const source=path.join(root,record.path),destination=path.join(isolated,record.path);
    fs.mkdirSync(path.dirname(destination),{recursive:true});fs.copyFileSync(source,destination);
    assert.equal(provenance.hashFile(destination),record.sha256,'Copied source changed: '+record.path);
  }
  run('git-init','git',['init','--quiet']);
  // Original tracked inputs may also match ignore rules; retain their tracked
  // status without copying the original Git object database or private remotes.
  run('git-index-public-inputs','git',['add','--force','--all']);
  const copied=provenance.sourceSnapshot(isolated);assert.deepEqual(copied.files,original.files);assert.equal(copied.sourceSha256,original.sourceSha256);
  result.checks.push('Exact reviewed public tracked/nonignored source files copied without private/generated trees or symlinks');
  run('npm-ci','cmd.exe',['/d','/s','/c','npm ci']);
  const manifest=path.join(isolated,'src-tauri/Cargo.toml');
  const metadata=JSON.parse(run('cargo-graph','cargo',['metadata','--locked','--no-default-features','--format-version','1','--manifest-path',manifest]));
  fs.writeFileSync(path.join(output,'cargo-graph.json'),JSON.stringify(metadata,null,2)+'\n');
  const local=metadata.packages.filter(pkg=>pkg.source===null);
  assert.equal(local.length,1,'Only the public package may be a path/workspace dependency');
  assert.equal(path.resolve(local[0].manifest_path),manifest);assert.equal(local[0].name,'select2ai-tauri');
  const active=metadata.resolve.nodes.find(node=>node.id===local[0].id);assert.ok(active);assert.deepEqual(active.features,[]);
  result.checks.push('Resolved Cargo graph contains exactly one local public package and no advanced/development features');
  const rust=walk(path.join(isolated,'src-tauri/src')).filter(file=>file.endsWith('.rs'));
  const forbiddenModule=/\b(?:mod|use\s+crate::)\s*(?:entitlement|cli|pi|opencode|hermes|obsidian_write|obsidian_capture|ocr|screenshot_job)\b/;
  for(const file of rust)assert.doesNotMatch(fs.readFileSync(file,'utf8'),forbiddenModule,'No private execution module in public Rust: '+file);
  const coreLib=fs.readFileSync(path.join(isolated,'src-tauri/src/lib.rs'),'utf8');
  const handlers=[...coreLib.matchAll(/tauri::generate_handler!\s*\[([\s\S]*?)\]/g)].flatMap(match=>match[1].split(',').map(item=>item.trim()).filter(Boolean));
  assert.ok(handlers.length,'Actual public handler registration must be found');
  for(const name of ['import_module_license','set_module_enabled','get_backend_defaults','choose_obsidian_vault','list_bots','start_screenshot'])assert.ok(!handlers.includes(name),'Private handler excluded: '+name);
  fs.writeFileSync(path.join(output,'public-handlers.json'),JSON.stringify(handlers,null,2)+'\n');
  run('cargo-build','cargo',['build','--locked','--release','--no-default-features','--manifest-path',manifest],isolated,{},90*60*1000);
  const exe=path.join(target,'release/select2ai-tauri.exe');assert.ok(fs.existsSync(exe));
  const verified=provenance.verifyBinary({coreRoot:isolated,assemblyRoot:isolated,edition:'core',buildProfile:'release',development:false,exe});
  assert.equal(verified.identity.coreSourceSha256,original.sourceSha256);assert.equal(verified.identity.productName,'s2ai');
  result.executable={path:exe,sha256:verified.exeSha256,identity:verified.identity};
  const frontend=JSON.parse(fs.readFileSync(path.join(isolated,'dist/build-variant.json'),'utf8'));
  assert.equal(frontend.productName,'s2ai');assert.deepEqual(frontend.features,[]);
  for(const asset of frontend.assets){
    assert.doesNotMatch(asset.path,/(?:^|\/)(?:pro-|screenshot|hermes|obsidian|ocr)/i);
    if(asset.path.endsWith('.html'))assert.doesNotMatch(fs.readFileSync(path.join(isolated,'dist',asset.path),'utf8'),/id=["'](?:tab-modules|panel-modules)["']|import_module_license|renderModuleSettings/);
  }
  fs.writeFileSync(path.join(output,'frontend-resources.json'),JSON.stringify(frontend,null,2)+'\n');
  result.checks.push('Fresh release EXE provenance matches copied public source; public handler and frontend resource inventories exclude private implementations');
  const ui=path.join(output,'runtime');fs.mkdirSync(ui);
  run('runtime-core-boundary',process.execPath,[path.join(isolated,'tests/test-free-mcp-ui.cjs')],isolated,{TAURI_TEST_EXE:exe,TAURI_TEST_MODE:'core',TAURI_TEST_ARTIFACT_DIR:ui,TAURI_TEST_SCRATCH_ROOT:path.join(work,'runtime')},10*60*1000);
  const runtime=JSON.parse(fs.readFileSync(path.join(ui,'result.json'),'utf8'));assert.equal(runtime.passed,true);assert.equal(runtime.exeSha256,verified.exeSha256);
  result.runtime={path:path.join(ui,'result.json'),sha256:provenance.hashFile(path.join(ui,'result.json')),checks:runtime.checks};
  assert.equal(provenance.sourceSnapshot(root).sourceSha256,original.sourceSha256,'Public source changed during isolated proof');
  assert.equal(provenance.sourceSnapshot(isolated).sourceSha256,original.sourceSha256,'Isolated source changed during build/runtime');
  result.checks.push('Actual isolated EXE rejects private IPC and inherited advanced configurations while free MCP direct/tools/retrieval/cancel/failure/timeout run with no license');
  result.passed=true;
}catch(error){result.error=error.stack;process.exitCode=1;}
finally{
  result.finishedAt=new Date().toISOString();
  fs.writeFileSync(path.join(output,'result.json'),JSON.stringify(result,null,2)+'\n');
  // Retain the fresh tree, target and logs as inspectable evidence; never reuse them.
  console.log((result.passed?'PASS':'FAIL')+' isolated s2ai boundary: '+path.join(output,'result.json'));
}
