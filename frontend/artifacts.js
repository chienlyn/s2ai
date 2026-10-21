// Read-only session artifacts. Paths/bytes are resolved by session-scoped Rust commands.
window.ArtifactPanel = { mount({workspace, button, getSessionId, onError}) {
  const {invoke}=window.__TAURI__.core;
  const panel=document.createElement('aside');panel.className='artifacts';panel.id='artifact-panel';panel.hidden=true;panel.setAttribute('aria-label','会话产物');
  panel.innerHTML=`<header class="artifact-heading"><h2>产物</h2><button class="artifact-close" type="button" aria-label="关闭产物面板">返回聊天</button></header>
    <div class="artifact-controls"><select class="artifact-files" aria-label="产物文件"></select><div class="artifact-actions">
    <button class="artifact-render" type="button">预览</button><button class="artifact-raw" type="button">原文</button>
    <button class="artifact-zoom" type="button" hidden>放大图片</button><button class="artifact-open" type="button">打开文件</button>
    <button class="artifact-folder" type="button">所在目录</button></div></div><div class="artifact-preview"></div>`;
  workspace.append(panel);
  const files=panel.querySelector('.artifact-files'),preview=panel.querySelector('.artifact-preview');
  const renderButton=panel.querySelector('.artifact-render'),rawButton=panel.querySelector('.artifact-raw'),zoomButton=panel.querySelector('.artifact-zoom');
  const openButton=panel.querySelector('.artifact-open'),folderButton=panel.querySelector('.artifact-folder');
  let session=null,rows=[],selected=null,raw=false,closed=false,revision=0,loading=0;
  function visible(value) {panel.hidden=!value;workspace.classList.toggle('panel-open',value);button.setAttribute('aria-expanded',String(value));}
  function reset() {session=null;rows=[];selected=null;raw=false;closed=false;revision++;loading++;files.replaceChildren();preview.replaceChildren();visible(false);button.hidden=true;}
  function notice(text) {const p=document.createElement('p');p.className='artifact-notice';p.textContent=text;preview.replaceChildren(p);}
  async function show(id,keepMode=false) {
    const token=++revision, sid=session;
    selected=id;files.value=String(id);if(!keepMode)raw=false;
    preview.classList.remove('zoomed');zoomButton.hidden=true;zoomButton.textContent='放大图片';
    zoomButton.setAttribute('aria-pressed','false');
    renderButton.hidden=rawButton.hidden=true;
    const row=rows.find(row=>row.id===id);if(!row)return;
    openButton.disabled=folderButton.disabled=row.missing;
    if(row.missing){notice('文件已移动或删除，无法预览。会话中的产物记录已保留。');return;}
    notice('正在读取产物…');
    try {
      const data=await invoke('read_artifact',{sessionId:sid,id});
      if(token!==revision || sid!==getSessionId())return;
      if(data.kind==='markdown'){
        renderButton.hidden=rawButton.hidden=false;
        renderButton.setAttribute('aria-pressed',String(!raw));rawButton.setAttribute('aria-pressed',String(raw));
        if(!raw){
          const content=document.createElement('div');preview.replaceChildren(content);
          await MarkdownView.render(content,data.text,true,{loadImage:relative=>invoke('read_artifact_image',{sessionId:sid,id,relative})});
        }else{const source=document.createElement('pre');source.textContent=data.text;preview.replaceChildren(source);}
      }else if(data.kind==='image'){
        const image=document.createElement('img');image.className='artifact-picture';image.alt=row.path;image.src=data.src;
        image.onerror=()=>{if(token===revision)notice('图片无法解码，请用默认应用打开。');};
        image.onclick=()=>zoomButton.click();preview.replaceChildren(image);zoomButton.hidden=false;
      }else if(data.kind==='text'){
        const source=document.createElement('pre');source.textContent=data.text;preview.replaceChildren(source);
      }else notice('此文件暂不支持内嵌预览。可以用默认应用打开，或查看所在目录。');
    }catch(error){if(token===revision && sid===getSessionId())notice(String(error));}
  }
  async function load(id,autoOpen=false) {
    if(!id){reset();return;}
    const token=++loading;
    try {
      const list=await invoke('list_artifacts',{sessionId:id});
      if(token!==loading || id!==getSessionId())return;
      const changedSession=session!==id;
      if(changedSession){closed=false;raw=false;selected=null;revision++;}
      session=id;rows=list;button.hidden=!rows.length;button.textContent='产物 · '+rows.length;
      if(!rows.length){visible(false);return;}
      files.replaceChildren();
      for(const row of rows){const option=new Option(row.path+' · '+Math.max(1,Math.ceil(row.size/1024))+' KiB'+(row.missing?' · 已移除':''),String(row.id));files.add(option);}
      const row=rows.find(row=>row.id===selected)||rows.find(row=>/\.(md|markdown)$/i.test(row.path))||rows[0];
      if((autoOpen||changedSession) && !closed)visible(true);
      await show(row.id,true);
    }catch(error){if(token===loading && id===getSessionId())onError(error);}
  }
  button.setAttribute('aria-controls',panel.id);button.setAttribute('aria-expanded','false');
  button.onclick=()=>{const open=panel.hidden;closed=!open;visible(open);if(open)files.focus();};
  function close(){closed=true;visible(false);button.focus();}
  panel.querySelector('.artifact-close').onclick=close;
  panel.onkeydown=e=>{if(e.key==='Escape'){e.stopPropagation();close();}};
  files.onchange=()=>show(Number(files.value));
  renderButton.onclick=()=>{raw=false;show(selected,true);};rawButton.onclick=()=>{raw=true;show(selected,true);};
  zoomButton.onclick=()=>{const enlarged=preview.classList.toggle('zoomed');zoomButton.textContent=enlarged?'适应窗口':'放大图片';zoomButton.setAttribute('aria-pressed',String(enlarged));};
  for(const [control,folder] of [[openButton,false],[folderButton,true]])control.onclick=()=>invoke('open_artifact',{sessionId:session,id:selected,folder}).catch(error=>notice(String(error)));
  reset();return {reset,load};
}};
