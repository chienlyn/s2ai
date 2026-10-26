'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const root=path.resolve(__dirname,'..');
const source=fs.readFileSync(path.join(root,'frontend/markdown.js'),'utf8').replace("import mermaid from 'mermaid';",'').replace('export async function render','async function render');
const ctx=vm.createContext({mermaid:{initialize(){}},console});vm.runInContext(source+'\nglobalThis.render=render;',ctx);
const element=()=>({classList:{add(){}},innerHTML:'',querySelectorAll(){return[]},querySelector(){return null}});
(async()=>{
 const e=element();await ctx.render(e,'Fact[1](#mcp-source-1)\n\n<a id="mcp-source-1"></a>\n1. [Evidence](https://example.org/evidence)',true);
 assert.match(e.innerHTML,/data-source-number="1"/);assert.match(e.innerHTML,/data-mcp-source="1"/);assert.match(e.innerHTML,/https:\/\/example.org\/evidence/);
 const malicious=element();await ctx.render(malicious,'<script>alert(1)</script> [bad](javascript:alert)\n```\n<a id="mcp-source-1"></a>\n```',true);assert.ok(!malicious.innerHTML.includes('<script>'));assert.ok(!malicious.innerHTML.includes('href="javascript:'));assert.ok(!malicious.innerHTML.includes('data-mcp-source='));
 for(const file of ['action.html','chat.html','message-actions.js']){const t=fs.readFileSync(path.join(root,'frontend',file),'utf8');assert.match(t,/executionStatus/);assert.match(t,/sequence/);}
 for(const file of ['src-tauri/src/ai_mcp.rs','frontend/settings.html']){const t=fs.readFileSync(path.join(root,file),'utf8');assert.doesNotMatch(t,/perplexity|unified-search|answer_only/i);}
 assert.match(fs.readFileSync(path.join(root,'frontend/settings.html'),'utf8'),/result-mappings/);
 console.log('PASS citation anchors, safe rendering, all step consumers, neutral MCP defaults and mapping editor');
})().catch(e=>{console.error(e);process.exitCode=1});
