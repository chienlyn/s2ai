// Read-only session artifacts plus global markdown notes. Artifact paths/bytes are
// resolved by session-scoped Rust commands; notes live under data/notes via ids.
window.ArtifactPanel = { mount({workspace, button, getSessionId, onError}) {
  const {invoke}=window.__TAURI__.core;
  const ICONS={
    artifacts:'<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><path d="m3.3 7 8.7 5 8.7-5M12 22V12"/></svg>',
    notes:'<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M14 3v5h5"/><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M8 13h8M8 17h5"/></svg>',
    new:'<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 5v14M5 12h14"/></svg>',
    del:'<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>',
    back:'<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m15 18-6-6 6-6"/></svg>',
    eye:'<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>',
    code:'<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m16 18 6-6-6-6M8 6l-6 6 6 6"/></svg>',
    notePlus:'<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M14 3v5h5"/><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M12 11v6M9 14h6"/></svg>',
    zoom:'<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.35-4.35M11 8v6M8 11h6"/></svg>',
    external:'<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14 21 3"/></svg>',
    folder:'<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z"/></svg>'};
  const iconFor=(control,name)=>{control.innerHTML=ICONS[name];control.dataset.icon=name;};
  const panel=document.createElement('aside');panel.className='artifacts';panel.id='artifact-panel';panel.hidden=true;panel.setAttribute('data-i18n-aria-label','artifact.panel');
  panel.innerHTML=`<header class="artifact-heading"><div class="artifact-modes" role="group">
    <button class="artifact-mode" type="button" data-mode="artifacts" data-i18n-aria-label="artifact.heading" data-icon="artifacts" aria-pressed="true"></button>
    <button class="artifact-mode" type="button" data-mode="notes" data-i18n-aria-label="notes.heading" data-icon="notes" aria-pressed="false"></button></div>
    <button class="artifact-close" type="button" data-i18n-aria-label="artifact.back" data-icon="back"></button></header>
    <div class="artifact-resize" role="separator" aria-orientation="vertical" data-i18n-aria-label="artifact.resize" tabindex="-1"></div>
    <div class="artifact-controls"><select class="artifact-files" data-i18n-aria-label="artifact.files"></select><div class="artifact-actions">
    <button class="artifact-render" type="button" data-i18n-aria-label="artifact.preview" data-icon="eye"></button>
    <button class="artifact-raw" type="button" data-i18n-aria-label="artifact.raw" data-icon="code"></button>
    <button class="artifact-note" type="button" hidden data-i18n-aria-label="notes.saveAs" data-icon="notePlus"></button>
    <button class="artifact-zoom" type="button" hidden data-i18n-aria-label="artifact.zoom" data-icon="zoom"></button>
    <button class="artifact-open" type="button" data-i18n-aria-label="artifact.open" data-icon="external"></button>
    <button class="artifact-folder" type="button" data-i18n-aria-label="artifact.folder" data-icon="folder"></button></div></div>
    <div class="notes-controls" hidden><select class="notes-files" data-i18n-aria-label="notes.list"></select><div class="artifact-actions">
    <button class="notes-new" type="button" data-i18n-aria-label="notes.new" data-icon="new"></button>
    <button class="notes-delete" type="button" data-i18n-aria-label="notes.delete" data-icon="del"></button>
    <span class="notes-status" role="status"></span></div></div>
    <div class="artifact-preview"></div>`;
  workspace.append(panel);
  const artifactControls=panel.querySelector('.artifact-controls'),notesControls=panel.querySelector('.notes-controls');
  const files=panel.querySelector('.artifact-files'),preview=panel.querySelector('.artifact-preview');
  const renderButton=panel.querySelector('.artifact-render'),rawButton=panel.querySelector('.artifact-raw'),zoomButton=panel.querySelector('.artifact-zoom');
  const openButton=panel.querySelector('.artifact-open'),folderButton=panel.querySelector('.artifact-folder'),noteButton=panel.querySelector('.artifact-note');
  const noteFiles=panel.querySelector('.notes-files'),newButton=panel.querySelector('.notes-new');
  const deleteButton=panel.querySelector('.notes-delete'),status=panel.querySelector('.notes-status'),notesToggle=panel.querySelector('[data-mode="notes"]');
  const notesEnabled=()=>window.Modules?.snapshot?.edition==='pro';
  const label=(el,key)=>{I18n.bind(el,key,{},'aria-label');el.title=I18n.t(key);};
  for(const el of panel.querySelectorAll('[data-icon]'))iconFor(el,el.dataset.icon);
  const grip=panel.querySelector('.artifact-resize');
  const RIGHT_W_KEY='hupo.rightPanelWidth';
  const clampRightW=w=>{
    const wsW=workspace.clientWidth||window.innerWidth||720;
    const minConv=360;
    const minW=340;
    const maxW=Math.max(minW, wsW - minConv);
    return Math.min(Math.max(minW, Math.round(w)), maxW);
  };
  const syncRightClamp=()=>{
    if(panel.hidden)return;
    const cur=parseInt(panel.style.width,10) || Math.round(panel.getBoundingClientRect().width);
    if(cur>0) panel.style.width=clampRightW(cur)+'px';
  };
  try{
    const saved=parseInt(localStorage.getItem(RIGHT_W_KEY)||'',10);
    if(saved>=240) panel.style.width=clampRightW(saved)+'px';
  }catch{}
  window.addEventListener('resize',syncRightClamp);
  new ResizeObserver(syncRightClamp).observe(workspace);
  grip.addEventListener('pointerdown',e=>{
    if(e.button!==0||!e.isPrimary)return;
    if(e.detail>=2){panel.style.width='';try{localStorage.removeItem(RIGHT_W_KEY);}catch{}return;}
    e.preventDefault();grip.setPointerCapture(e.pointerId);
    const move=ev=>{if(ev.pointerId!==e.pointerId)return;
      const right=workspace.getBoundingClientRect().right;
      panel.style.width=clampRightW(right-ev.clientX)+'px';};
    const end=ev=>{if(ev.pointerId!=null&&ev.pointerId!==e.pointerId)return;
      grip.removeEventListener('pointermove',move);grip.removeEventListener('pointerup',end);grip.removeEventListener('pointercancel',end);
      const finalW=parseInt(panel.style.width,10);
      if(finalW>=300){try{localStorage.setItem(RIGHT_W_KEY,String(finalW));}catch{}}};
    grip.addEventListener('pointermove',move);grip.addEventListener('pointerup',end);grip.addEventListener('pointercancel',end);
  });

  let session=null,rows=[],selected=null,raw=false,closed=false,revision=0,loading=0,artifactText=null;
  const messageArtifacts=new Map();
  let mode='artifacts',notesRows=[],noteSelected=null,noteRow=null,noteDraft=false,noteDirty=false,noteSaveTimer=null,noteLoading=0,noteRevision=0,noteRenderRev=0;
  let notesWasEnabled=false;
  function gateNotes() {
    const on=notesEnabled();
    notesToggle.hidden=!on;
    if(!on&&mode==='notes')setMode('artifacts');
    if(on&&!notesWasEnabled)loadNotes();
    notesWasEnabled=on;
  }
  function updateButton(){button.hidden=!(rows.length||notesRows.length);}
  function visible(value) {panel.hidden=!value;workspace.classList.toggle('panel-open',value);button.setAttribute('aria-expanded',String(value));}
  function reset() {session=null;rows=[];messageArtifacts.clear();selected=null;raw=false;closed=false;revision++;loading++;artifactText=null;files.replaceChildren();preview.replaceChildren();if(!panel.classList.contains('wb-mode-active'))visible(false);updateButton();}
  function registerMessage(id,key,blocks) {
    if(id!==getSessionId())return [];
    if(session!==id){reset();session=id;}
    const extensions={markdown:'md',md:'md',mermaid:'mmd',javascript:'js',typescript:'ts',python:'py'};
    const items=blocks.map((block,index)=>({
      id:'message:'+key+':'+index,path:(window.I18n?.t('artifact.answerPrefix')||'回答 ')+key+' · '+(index+1)+'.'+(extensions[block.language]||block.language.replace(/[^a-z0-9_-]/g,'')||'txt'),
      size:new TextEncoder().encode(block.text).length,
      data:{kind:/^(md|markdown)$/.test(block.language)?'markdown':block.language==='mermaid'?'mermaid':'text',text:block.text}
    }));
    messageArtifacts.set(key,items);
    return items.map(item=>item.id);
  }
  function notice(key,error) {const p=document.createElement('p');p.className='artifact-notice';if(error){p.textContent=I18n.error(error);p.uiError=error;}else I18n.bind(p,key);preview.replaceChildren(p);}
  function setMode(value) {
    mode=value;
    for(const toggle of panel.querySelectorAll('.artifact-mode'))toggle.setAttribute('aria-pressed',String(toggle.dataset.mode===value));
    artifactControls.hidden=value!=='artifacts';notesControls.hidden=value!=='notes';
    preview.classList.remove('editing');
    if(value==='notes')loadNotes();else if(selected!=null)show(selected,true);else preview.replaceChildren();
  }
  function localize() {
    I18n.apply(panel);
    for(const el of panel.querySelectorAll('[data-i18n-aria-label]'))el.title=I18n.t(el.getAttribute('data-i18n-aria-label'));
    for(const option of files.options){const row=rows.find(row=>String(row.id)===option.value);if(row)option.textContent=row.path+' · '+I18n.number(Math.max(1,Math.ceil(row.size/1024)))+' KiB'+(row.missing?I18n.t('artifact.removed'):'');}
    for(const option of noteFiles.options){const row=notesRows.find(row=>row.id===option.value);if(row&&!row.title)option.textContent=I18n.t('notes.untitled');}
    for(const p of preview.querySelectorAll('.artifact-notice'))if(p.uiError)p.textContent=I18n.error(p.uiError);
  }
  async function show(id,keepMode=false) {
    const token=++revision, sid=session;
    selected=id;files.value=String(id);if(!keepMode)raw=false;
    preview.classList.remove('zoomed');preview.classList.remove('editing');zoomButton.hidden=true;I18n.bind(zoomButton,'artifact.zoom');
    zoomButton.setAttribute('aria-pressed','false');
    renderButton.hidden=rawButton.hidden=true;artifactText=null;noteButton.hidden=true;
    const row=rows.find(row=>row.id===id);if(!row)return;
    openButton.disabled=folderButton.disabled=!!(row.missing||row.data);
    if(row.missing){notice('artifact.missing');return;}
    notice('artifact.loading');
    try {
      const data=row.data||await invoke('read_artifact',{sessionId:sid,id});
      if(token!==revision || sid!==getSessionId())return;
      if(data.kind==='markdown'||data.kind==='mermaid'){
        artifactText=data.text;noteButton.hidden=!notesEnabled();
        renderButton.hidden=rawButton.hidden=false;
        renderButton.setAttribute('aria-pressed',String(!raw));rawButton.setAttribute('aria-pressed',String(raw));
        if(!raw){
          const content=document.createElement('div');content.setAttribute('data-i18n-skip','');preview.replaceChildren(content);
          const text=data.kind==='mermaid'?'```mermaid\n'+data.text+'\n```':data.text;
          await MarkdownView.render(content,text,true,row.data?{}:{loadImage:relative=>invoke('read_artifact_image',{sessionId:sid,id,relative})});
        }else{const source=document.createElement('pre');source.textContent=data.text;preview.replaceChildren(source);}
      }else if(data.kind==='image'){
        const image=document.createElement('img');image.className='artifact-picture';image.alt=row.path;image.src=data.src;
        image.onerror=()=>{if(token===revision)notice('artifact.decode');};
        image.onclick=()=>zoomButton.click();preview.replaceChildren(image);zoomButton.hidden=false;
      }else if(data.kind==='text'){
        artifactText=data.text;noteButton.hidden=!notesEnabled();
        const source=document.createElement('pre');source.textContent=data.text;preview.replaceChildren(source);
      }else notice('artifact.unsupported',data.reason);
    }catch(error){if(token===revision && sid===getSessionId())notice(null,error);}
  }
  async function load(id,autoOpen=false) {
    if(!id){reset();return;}
    const token=++loading;
    try {
      const list=await invoke('list_artifacts',{sessionId:id});
      if(token!==loading || id!==getSessionId())return;
      const changedSession=session!==id;
      if(changedSession){closed=false;raw=false;selected=null;revision++;}
      const previous=rows;
      if(changedSession)messageArtifacts.clear();
      session=id;rows=[...list,...[...messageArtifacts.values()].flat()];updateButton();
      if(!rows.length){visible(false);return;}
      files.replaceChildren();
      for(const row of rows)files.add(new Option(row.path,String(row.id)));
      localize();
      const fresh=rows.filter(row=>!previous.some(old=>old.id===row.id&&old.size===row.size&&old.data?.text===row.data?.text));
      const row=(autoOpen&&fresh.at(-1))||rows.find(row=>row.id===selected)||rows.find(row=>/\.(md|markdown|mmd)$/i.test(row.path))||rows[0];
      if((autoOpen||changedSession) && !closed){
        if(mode==='notes'){
          if(pendingCreate)await pendingCreate;
          await flushNote();
          if(token!==loading || id!==getSessionId() || closed || noteDirty)return;
          selected=null;setMode('artifacts');
        }
        visible(true);
      }
      if(mode==='artifacts')await show(row.id,row.id===selected);else selected=row.id;
    }catch(error){if(token===loading && id===getSessionId())onError(error);}
  }
  function fillNoteOptions() {
    noteFiles.replaceChildren();
    for(const row of notesRows)noteFiles.add(new Option(row.title||I18n.t('notes.untitled'),row.id));
  }
  let pendingCreate=null,draftGen=0;
  async function blurRender(editor,renderEl) {
    const rev=++noteRenderRev,text=editor.value;
    if(!text.trim()){renderEl.hidden=true;editor.hidden=false;return;}
    await MarkdownView.render(renderEl,text,true).catch(()=>{});
    if(rev!==noteRenderRev||editor.value!==text)return;
    editor.hidden=true;renderEl.hidden=false;
  }
  function noteInput(editor) {
    return ()=>{
      I18n.bind(status,'notes.saving');
      if(noteDraft){
        if(!pendingCreate){
          const gen=noteDraft;
          pendingCreate=(async()=>{
            try{
              const note=await invoke('create_note',{text:editor.value});
              pendingCreate=null;
              if(noteDraft!==gen)return; // abandoned or replaced while creating
              noteDraft=false;noteSelected=note.id;noteRow=note;noteDirty=false;
              notesRows.unshift({id:note.id,title:note.title,preview:note.preview,mtimeMs:note.mtimeMs});
              fillNoteOptions();noteFiles.value=note.id;updateButton();I18n.bind(status,'notes.saved');
              if(editor.value!==note.body){noteDirty=true;noteSaveTimer=setTimeout(()=>{noteSaveTimer=null;flushNote();},0);}
            }catch(error){pendingCreate=null;onError(error);}
          })();
        }
        return;
      }
      noteDirty=true;clearTimeout(noteSaveTimer);noteSaveTimer=setTimeout(()=>{noteSaveTimer=null;flushNote();},300);
    };
  }
  async function flushNote() {
    if(noteSaveTimer){clearTimeout(noteSaveTimer);noteSaveTimer=null;}
    const editor=preview.querySelector('.note-editor');
    if(noteDraft||!editor||!noteDirty||!noteSelected)return;
    const text=editor.value;noteDirty=false;
    try{await invoke('write_note',{id:noteSelected,text});I18n.bind(status,'notes.saved');}
    catch(error){noteDirty=true;onError(error);}
  }
  async function showNote(id,token,focusEditor=true) {
    const revision=++noteRevision;
    try {
      const data=await invoke('read_note',{id});
      if(revision!==noteRevision||token!==noteLoading)return;
      noteRow=data;noteSelected=id;noteFiles.value=id;noteDraft=false;status.textContent='';
      deleteButton.classList.remove('armed');label(deleteButton,'notes.delete');
      startEditor(focusEditor);   // Notes are always editable; edits autosave after 300ms.
    }catch(error){if(revision===noteRevision&&token===noteLoading)notice(null,error);}
  }
  async function loadNotes(selectId) {
    if(!notesEnabled())return;
    const token=++noteLoading;
    try {
      const list=await invoke('list_notes');
      if(token!==noteLoading)return;
      notesRows=list;updateButton();
      if(mode!=='notes')return;
      fillNoteOptions();
      const row=list.find(row=>row.id===(selectId||noteSelected))||list[0];
      if(!row){noteSelected=null;noteRow=null;deleteButton.classList.remove('armed');label(deleteButton,'notes.delete');notice('notes.empty');return;}
      await showNote(row.id,token);
    }catch(error){if(token===noteLoading){if(mode==='notes')notice(null,error);else onError(error);}}
  }
  button.setAttribute('aria-controls',panel.id);button.setAttribute('aria-expanded','false');
  button.onclick=()=>{
    const open=panel.hidden;closed=!open;
    if(open&&!rows.length&&notesRows.length&&notesEnabled())setMode('notes');
    visible(open);if(open)(mode==='notes'?noteFiles:files).focus();
  };
  function close(){flushNote();closed=true;visible(false);button.focus();}
  panel.querySelector('.artifact-close').onclick=close;
  panel.onkeydown=e=>{if(e.key==='Escape'){e.stopPropagation();close();}};
  for(const toggle of panel.querySelectorAll('.artifact-mode'))toggle.onclick=()=>{if(toggle.dataset.mode==='notes'&&!notesEnabled())return;if(mode!==toggle.dataset.mode){flushNote();setMode(toggle.dataset.mode);}};
  files.onchange=()=>{const row=rows.find(row=>String(row.id)===files.value);if(row)show(row.id);};
  renderButton.onclick=()=>{raw=false;show(selected,true);};rawButton.onclick=()=>{raw=true;show(selected,true);};
  zoomButton.onclick=()=>{const enlarged=preview.classList.toggle('zoomed');label(zoomButton,enlarged?'artifact.fit':'artifact.zoom');zoomButton.setAttribute('aria-pressed',String(enlarged));};
  noteButton.onclick=async()=>{
    if(artifactText==null)return;noteButton.disabled=true;
    try{const note=await invoke('create_note',{text:artifactText});if(mode!=='notes')setMode('notes');await loadNotes(note.id);}
    catch(error){notice(null,error);}finally{noteButton.disabled=false;}
  };
  for(const [control,folder] of [[openButton,false],[folderButton,true]])control.onclick=()=>invoke('open_artifact',{sessionId:session,id:selected,folder}).catch(error=>notice(null,error));
  noteFiles.onchange=()=>{flushNote();showNote(noteFiles.value,noteLoading);};
  function buildEditor(body,focusEditor=true) {
    const editor=document.createElement('textarea');editor.className='note-editor';editor.value=body;
    editor.setAttribute('aria-label',I18n.t('notes.editor'));editor.setAttribute('data-i18n-aria-label','notes.editor');
    editor.oninput=noteInput(editor);
    const renderEl=document.createElement('div');renderEl.className='note-render';renderEl.hidden=true;renderEl.setAttribute('data-i18n-skip','');
    editor.addEventListener('focus',()=>{renderEl.hidden=true;editor.hidden=false;});
    editor.addEventListener('blur',()=>blurRender(editor,renderEl));
    renderEl.onclick=()=>{renderEl.hidden=true;editor.hidden=false;editor.focus();};
    preview.replaceChildren(editor,renderEl);
    if(focusEditor){editor.focus();editor.setSelectionRange(editor.value.length,editor.value.length);}
  }
  function startEditor(focusEditor=true) {
    preview.classList.add('editing');
    buildEditor(noteRow?.body||'',focusEditor);
  }
  newButton.onclick=async()=>{
    await flushNote();
    noteSelected=null;noteRow={body:''};noteDraft=++draftGen;
    startEditor();
  };
  deleteButton.onclick=async()=>{
    if(!noteSelected)return;
    if(!deleteButton.classList.contains('armed')){
      deleteButton.classList.add('armed');label(deleteButton,'notes.deleteConfirm');
      setTimeout(()=>{deleteButton.classList.remove('armed');label(deleteButton,'notes.delete');},3000);
      return;
    }
    deleteButton.disabled=true;
    try{await invoke('delete_note',{id:noteSelected});await loadNotes();}
    catch(error){notice(null,error);deleteButton.disabled=false;}
  };
  I18n.subscribe(localize);I18n.apply(panel);
  gateNotes();window.Modules?.subscribe?.(()=>gateNotes());
  // Live refresh after background appends (clipboard capture / selection excerpt shortcuts).
  const noteEventListen=window.__TAURI__?.event?.listen;
  if(noteEventListen)noteEventListen('notes-changed',async event=>{
    if(!notesEnabled())return;
    const id=event?.payload?.id;
    if(mode!=='notes'){loadNotes().catch(()=>{});return;}
    try{
      const list=await invoke('list_notes');
      notesRows=list;updateButton();fillNoteOptions();
      if(noteDraft||noteDirty)return;              // mid-edit: refresh the list only
      const refocus=preview.contains(document.activeElement);
      if(id===noteSelected)await showNote(noteSelected,noteLoading,false);
      else if(!noteSelected&&list.length)await showNote(list[0].id,noteLoading,false);
      else{if(noteSelected)noteFiles.value=noteSelected;return;}
      if(refocus)preview.querySelector('.note-editor')?.focus();
    }catch{}
  });
  function openNotes() {
    if(!notesEnabled())return false;
    flushNote();closed=false;setMode('notes');visible(true);
    noteFiles.focus();
    return true;
  }
  async function open(id) {
    const sid=getSessionId();
    await load(sid);
    if(sid!==getSessionId()||!rows.some(row=>row.id===id))return;
    if(pendingCreate)await pendingCreate;
    await flushNote();
    if(sid!==getSessionId()||noteDirty)return;
    closed=false;setMode('artifacts');visible(true);await show(id);
  }
  reset();loadNotes().catch(()=>{});return {reset,load,openNotes,registerMessage,open};
}};
