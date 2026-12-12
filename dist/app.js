import {snake, starter} from './programs.js?v=2';
import {Compiler, Runner, bindCanvasInput} from './emscripten-adapter.js?v=11';
import {snapshot, sameSnapshot, validSnapshot, needsBackup, copySource} from './backup.js?v=5';
import {OutputMirror} from './output-mirror.js?v=12';
import {isStarter, newSource, readStarter} from './starters.js?v=2';
import {rememberVersion, setupVersions} from './versions.js?v=1';
import {setupEditorTools, setupPlacement, insertCode, sourceColumn, suggestedEdit} from './editor-tools.js?v=1';
import {setupInspector} from './inspector.js?v=1';
import {setupCheck} from './setup-check.js?v=2';
import {setupCompletions} from './editor-completion.js?v=1';

const $ = id => document.getElementById(id);
const compiler = new Compiler();
const setupTest=setupCheck(compiler);
const custom = {id:'custom',title:'My program',group:'Your workspace',description:'Edit the starter or choose New to begin another program.',page:null,code:starter,exercise:'Write your own C or C++ program, or open an existing source file.',notes:['A single source file is compiled with the included C/C++ standard library and graphics headers.']};
let current = custom, catalog, focusBeforeLibrary;
let runner, runToken=0, busy=false, active=false, saveTimer, toastTimer, errorLines=[], lastDiagnostic='';
let outputWidth=500,outputHeight=500,lastCode='',lastLanguage='',ignoreChange=false;
let sourceErrors=[], errorIndex=0, editedSinceRun=false, draftChanged=false;
const sessionDrafts=new Map();
let retained=null,replacement=null,outputGeneration=0,frameRevision=0,compiledArtifact=null;
const draftPrefix = 'gllab:draft:v1:';
const storageKey = id => draftPrefix + id;
const read = key => {try{return localStorage.getItem(key);}catch{return null;}};
const write = (key,value) => {try{localStorage.setItem(key,value);return true;}catch{return false;}};
let personalStem='my-program';
const sourceSnapshot=()=>({...snapshot(editor.getValue(),$('language').value),stem:current===custom?personalStem:undefined});
const originalSnapshot=lab=>snapshot(lab.code,'cpp');
function readDraft(lab){
  if(sessionDrafts.has(lab.id))return sessionDrafts.get(lab.id);
  try{
    const draft=JSON.parse(read(storageKey(lab.id)));
    if(validSnapshot(draft))return {...draft,retained:validSnapshot(draft.retained)?draft.retained:null};
  }catch{}
  return null;
}
function updateBackupStatus(value=sourceSnapshot()){
  const pending=needsBackup(value,originalSnapshot(current),retained);
  if($('backupStatus').dataset.pending===String(pending))return;
  $('backupStatus').textContent=pending?'Download or copy to keep a backup.':'Drafts stay in this browser.';
  $('backupStatus').dataset.pending=String(pending);
}
async function loadCatalog() {
  if (!catalog) {
    const {labs} = await import('./labs.js?v=5');
    catalog = [...labs, custom];
  }
}
function hasPrivateDrafts() {
  try {
    return Object.keys(localStorage).some(key =>
      key.startsWith(draftPrefix) && key !== storageKey(custom.id) && key !== storageKey(snake.id));
  } catch { return false; }
}
function loadCatalogForSavedDrafts() {
  // Older drafts need their original source for the existing beforeunload check.
  if (!catalog && hasPrivateDrafts()) loadCatalog().catch(() => {});
}
function hasUnbackedWork() {
  if (!catalog && hasPrivateDrafts()) return true;
  return (catalog ?? [snake, custom]).some(lab => {
    const draft = lab === current ? {...sourceSnapshot(), retained} : readDraft(lab);
    return draft && needsBackup(draft, originalSnapshot(lab), draft.retained);
  });
}
const mirror=new OutputMirror({state:()=>({generation:outputGeneration,width:outputWidth,height:outputHeight,title:$('windowTitle').textContent,status:$('statusText').textContent,active,busy,hasFrame:$('canvasPlaceholder').hidden,console:(flushLog(),$('consoleOutput').textContent),theme:document.documentElement.dataset.theme==='light'?'light':'dark'}),revision:()=>frameRevision,
  capture:async()=>{
    if(!runner)return null;
    try{return await createImageBitmap($('canvas'));}
    catch{return runner?.snapshot();}
  },input:event=>runner?.handleEvent(event),stop:()=>stop(),blocked:()=>toast('The output tab was blocked. Allow pop-ups for this site and try again.')});
window.addEventListener('gllab:theme',()=>mirror.update());
const editor = CodeMirror.fromTextArea($('source'), {
  mode:'text/x-c++src',lineNumbers:true,indentUnit:4,tabSize:4,indentWithTabs:false,
  matchBrackets:true,autoCloseBrackets:true,styleActiveLine:true,lineWrapping:false,
  extraKeys:{'Ctrl-Enter':()=>run(),'Cmd-Enter':()=>run(),'Ctrl-S':()=>downloadSource(),'Cmd-S':()=>downloadSource(),'Ctrl-/':'toggleComment','Cmd-/':'toggleComment',
    'Tab':cm=>cm.somethingSelected()?cm.indentSelection('add'):cm.replaceSelection('    ','end','+input'),
    'Shift-Tab':cm=>cm.indentSelection('subtract')}
});
editor.getInputField().setAttribute('aria-label','C or C++ source code');
const resetEditorTools=setupEditorTools(editor,toast);
const placement=setupPlacement(editor);
setupCompletions(editor);
const inspector=setupInspector(text=>{
  window.dispatchEvent(new CustomEvent('gllab:view',{detail:{view:'editor'}}));
  resetEditorTools();
  placement.open(text);
});
setupVersions({
  getId:()=>current.id,getSource:sourceSnapshot,toast,
  restore:value=>selectLab(current,{source:value.code,language:value.language,stem:value.stem})
});
// Reading preferences: code size and line wrapping persist per browser. Phones wrap by default.
let fontSize=Math.max(11,Math.min(22,Number(read('gllab:fontSize'))||14));
const storedWrap=read('gllab:wrap');
let preferredWrap=false;
function updateLineWrapping(){
  const width=$('editorHost').clientWidth;
  if(!width)return;
  // Narrow panes scroll long lines instead of squeezing code into a vertical strip.
  const on=preferredWrap&&width>=360;
  if(editor.getOption('lineWrapping')!==on)editor.setOption('lineWrapping',on);
  $('wrapBtn').setAttribute('aria-pressed',String(on));
  $('wrapBtn').title=width<360?'Long lines scroll in narrow panes. Widen the editor to wrap lines.':'Wrap long lines';
}
function setWrap(on){preferredWrap=on;updateLineWrapping();}
new ResizeObserver(updateLineWrapping).observe($('editorHost'));
setWrap(storedWrap===null?matchMedia('(max-width: 760px)').matches:storedWrap==='true');
editor.getWrapperElement().style.fontSize=`${fontSize}px`;
// Wrapped continuation lines hang at the line's own indentation instead of column 0.
editor.on('renderLine',(cm,line,element)=>{
  if(!cm.getOption('lineWrapping'))return;
  const fullIndent=CodeMirror.countColumn(/^\s*/.exec(line.text)[0],null,cm.getOption('tabSize'))*cm.defaultCharWidth();
  // Keep continuation indentation proportional to the current pane, leaving room for words.
  const contentWidth=Math.max(0,cm.getScrollInfo().clientWidth-cm.getGutterElement().offsetWidth-8);
  const indent=Math.min(fullIndent,80,contentWidth*.2);
  element.style.textIndent=`-${indent}px`;
  element.style.paddingLeft=`${4+indent}px`;
});
editor.refresh();
editor.on('cursorActivity',()=>{const p=editor.getCursor();$('cursorPosition').textContent=`Ln ${p.line+1}, Col ${p.ch+1}`;});
function sourceChanged(){
  if(ignoreChange)return;
  draftChanged=true;
  const value=sourceSnapshot();
  clearTimeout(saveTimer);
  if($('savedState').textContent!=='Saving…')$('savedState').textContent='Saving…';
  $('dirtyDot').hidden=value.code===current.code;
  if(lastCode){
    editedSinceRun=value.code!==lastCode||value.language!==lastLanguage;
    if(!busy){
      if(editedSinceRun)$('statusText').textContent='Edited · run to update';
      else if(active)$('statusText').textContent='Running';
      else if($('statusText').textContent==='Edited · run to update')$('statusText').textContent='Ready to run';
    }
    if($('canvasPlaceholder').hidden)$('previousOutput').hidden=!editedSinceRun&&active;
  }
  saveTimer=setTimeout(saveDraft,350);
  updateBackupStatus(value);
  clearErrors();
}
editor.on('changes',sourceChanged);
function setSavedState(saved){
  $('savedState').textContent=saved?'Draft saved on this device':'Saved in this tab only · download your code';
  $('savedState').dataset.ok=String(saved);
}
function saveDraft(){
  clearTimeout(saveTimer);
  // A tab with no edits must never overwrite a newer draft from another tab.
  if(!draftChanged)return;
  const draft={...sourceSnapshot(),retained};
  const saved=write(storageKey(current.id),JSON.stringify(draft));
  if(saved)sessionDrafts.delete(current.id);
  else sessionDrafts.set(current.id,draft);
  draftChanged=false;
  setSavedState(saved);
  updateBackupStatus(draft);
}
// Build progress follows the compiler's real status messages: load, graphics libraries, compile, start.
const buildSteps=['load','libs','compile','start'],stepRange=[[4,30],[30,60],[60,92],[92,100]];
let stepReached=-1,libsUsed=false;
function stepItem(name){return $('buildSteps').querySelector(`[data-step="${name}"]`);}
function resetBuild(phase='idle'){stepReached=-1;libsUsed=false;$('buildSteps').dataset.phase=phase;for(const name of buildSteps){const item=stepItem(name);item.dataset.state='';item.removeAttribute('aria-current');}}
function advanceBuild(name,fraction=0){
  const index=buildSteps.indexOf(name);if(index<stepReached)return;
  if(name==='libs')libsUsed=true;
  buildSteps.forEach((step,i)=>{const item=stepItem(step);if(i<index)item.dataset.state=step==='libs'&&!libsUsed?'skip':'done';if(i===index)item.dataset.state='active';if(i===index)item.setAttribute('aria-current','step');else item.removeAttribute('aria-current');});
  stepReached=index;const [from,to]=stepRange[index];$('progressFill').style.width=`${from+(to-from)*Math.max(0,Math.min(1,fraction))}%`;
}
function finishBuild(phase){
  $('buildSteps').dataset.phase=phase;
  buildSteps.forEach((step,i)=>{const item=stepItem(step);item.removeAttribute('aria-current');if(phase==='error'){if(i===stepReached)item.dataset.state='error';}else item.dataset.state=step==='libs'&&!libsUsed?'skip':'done';});
}
function reportProgress(message){
  const text=String(message),count=text.match(/(\d+)\s*\/\s*(\d+)/);
  if(/GL4ES|graphics librar/i.test(text))advanceBuild('libs',count?count[1]/count[2]:.1);
  else if(/^Compiling/i.test(text))advanceBuild('compile',.25);
  else if(/initialized|ready/i.test(text))advanceBuild('load',.95);
  else advanceBuild('load',.3);
}
function toast(message){clearTimeout(toastTimer);$('toast').textContent=message;$('toast').hidden=false;toastTimer=setTimeout(()=>$('toast').hidden=true,3000);}
function cleanStem(value) {
  if(typeof value!=='string')return '';
  const stem=value.trim().replace(/\.(?:cpp|cc|cxx|c|h|txt)$/i,'').trim();
  if(!stem||stem.length>100||/[\\/:*?"<>|\x00-\x1f\u202a-\u202e\u2066-\u2069]|\.$/.test(stem)||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem))return '';
  return stem;
}
function filename(lab = current, language = $('language').value, sourceName = personalStem) {
  let stem = sourceName;
  if (lab === snake) stem = 'snake';
  else if (lab !== custom) stem = $('sidebar').hidden ? 'program' : `lab-${lab.id.toLowerCase()}`;
  return `${stem}.${language === 'c' ? 'c' : 'cpp'}`;
}
function updateFilename(){
  const name=filename(),split=name.lastIndexOf('.');
  const stem=document.createElement('span');
  stem.textContent=name.slice(0,split);
  $('fileName').replaceChildren(stem,name.slice(split));
  $('fileName').title=name;
}
function renderLibrary(){
  const sidebar = $('sidebar');
  if (sidebar.hidden) {
    sidebar.replaceChildren();
    sidebar.removeAttribute('aria-labelledby');
    return;
  }
  if (!sidebar.childElementCount) {
    sidebar.innerHTML = `<div class="library-heading"><h2 id="sidebarTitle">Lab library</h2><span class="count"></span></div>
      <label class="search-box"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10" cy="10" r="6.5"/><path d="m15 15 5 5"/></svg><input id="labSearch" type="search" placeholder="Find a lab…" aria-label="Search labs"></label>
      <nav id="labList" aria-label="Choose a lab"></nav>
      <div class="sidebar-bottom"><p>Your edits stay in this browser.<br>Download a copy to keep it.</p></div>`;
    sidebar.setAttribute('aria-labelledby', 'sidebarTitle');
    $('labSearch').addEventListener('input', renderLibrary);
  }
  $('labList').replaceChildren();
  if (!catalog) return;
  sidebar.querySelector('.count').textContent = String(catalog.filter(lab => lab.id !== 'custom').length);
  const query=$('labSearch').value.trim().toLowerCase();
  const visible=catalog.filter(lab=>(lab.id!=='custom'||current.id==='custom'||sessionDrafts.has('custom')||read(storageKey('custom')))&&`${lab.id} ${lab.title} ${lab.group}`.toLowerCase().includes(query));
  for(const group of [...new Set(visible.map(l=>l.group))]){
    const section=document.createElement('div');section.className='lab-group';
    const heading=document.createElement('h3');heading.textContent=group;section.append(heading);
    for(const lab of visible.filter(l=>l.group===group)){
      const button=document.createElement('button');button.className=`lab-button${lab.id===current.id?' active':''}`;button.dataset.lab=lab.id;button.setAttribute('aria-current',lab.id===current.id?'page':'false');
      const number=document.createElement('span');number.className='lab-number';number.textContent=lab.id==='custom'?'<>':lab.id.padStart(2,'0');
      const title=document.createElement('span');title.textContent=lab.title;button.append(number,title);button.addEventListener('click',()=>selectLab(lab));section.append(button);
    }$('labList').append(section);
  }
  if(!visible.length){const p=document.createElement('p');p.className='empty-search';p.textContent='No matching labs.';$('labList').append(p);}
}
function updateLessonControls() {
  const privateView = !$('sidebar').hidden;
  $('breadcrumb').hidden = !privateView && current !== custom;
  $('lessonToggle').hidden = !privateView || current === custom;
  $('lessonToggle').setAttribute('aria-expanded', 'false');
  $('lessonNotes').hidden = true;
}
let libraryOpenedAt = 0;
function setLibraryVisible(visible) {
  const sidebar = $('sidebar');
  const wasVisible = !sidebar.hidden;
  if (wasVisible === visible) return;
  const restoreFocus = sidebar.contains(document.activeElement) || document.activeElement === $('lessonToggle');
  if (visible) {
    focusBeforeLibrary = document.activeElement;
    libraryOpenedAt = performance.now();
  }
  sidebar.hidden = !visible;
  updateLessonControls();
  updateFilename();
  renderLibrary();
  if (visible) {
    if (!matchMedia('(pointer: coarse)').matches) $('labSearch').focus();
    if (!catalog) loadCatalog().then(renderLibrary).catch(() => {
      if (!sidebar.hidden) $('labList').textContent = 'Could not load the examples. Reload the page to try again.';
    });
  } else {
    if (restoreFocus) {
      if (focusBeforeLibrary?.isConnected && focusBeforeLibrary !== document.body) focusBeforeLibrary.focus();
      else editor.focus();
    }
    focusBeforeLibrary = null;
  }
  editor.refresh();
}
function setProgramUrl(lab) {
  const hash = lab === snake ? '#snake' : '';
  if (location.hash !== hash) history.replaceState(null, '', location.pathname + location.search + hash);
}
function selectLab(lab,{initial=false,source=null,language=null,fromFile=false,stem}={}){
  if(!initial)saveDraft();
  setupTest.cancel();
  placement.close();
  resetEditorTools();
  for(const id of ['newDialog','versionsDialog','resetDialog','nameDialog'])if($(id).open)$(id).close();
  stop(false);current=lab;lastCode='';lastLanguage='';editedSinceRun=false;clearErrors();compiledArtifact=null;$('exportBuildBtn').disabled=true;
  const draft=readDraft(lab);
  if(lab===custom)personalStem=cleanStem(stem??draft?.stem)||'my-program';
  $('fileTab').disabled=lab!==custom;
  $('fileTab').title=lab===custom?'Rename source file':'';
  retained=fromFile?snapshot(source,language??'cpp'):draft?.retained??null;
  ignoreChange=true;
  editor.setValue(source??draft?.code??lab.code);
  editor.clearHistory();
  ignoreChange=false;
  $('language').value=language??draft?.language??'cpp';updateLanguage();
  setupTest.reset();
  $('lessonTitle').textContent=lab.title;$('lessonDescription').textContent=lab.description;
  updateLessonControls();
  const personal=lab.id==='custom';
  $('resetDialog').querySelector('h2').textContent=personal?'Reset your program?':'Restore this example?';
  $('resetDialog').querySelector('p').textContent=(personal?'Your saved source will be replaced by the starter program.':'Your saved edits will be replaced by the original example.')+' Download or copy important code before replacing it.';
  $('confirmReset').textContent=personal?'Reset program':'Restore example';
  $('resetBtn').title=personal?'Restore the starter program':'Restore the original example';
  $('breadcrumb').replaceChildren(document.createTextNode(lab.group),Object.assign(document.createElement('span'),{textContent:'/'}),document.createTextNode(lab.id==='custom'?'New program':`Lab ${lab.id.padStart(2,'0')}`));
  $('exercise').textContent=lab.exercise;$('notes').replaceChildren(...lab.notes.map(note=>Object.assign(document.createElement('li'),{textContent:note})));
  $('pageReference').textContent=lab.page?`Adapted from the COMP 461 lab manual · page ${lab.page}`:'Your own C/C++ source';
  $('dirtyDot').hidden=editor.getValue()===lab.code;
  if (!$('sidebar').hidden && matchMedia('(max-width: 760px)').matches) setLibraryVisible(false);
  else renderLibrary();
  $('canvasPlaceholder').hidden=false;$('statusText').textContent='Ready to compile';$('statusLed').className='status-led';
  $('consoleOutput').classList.remove('error');resetLog((personal?'Ctrl+F  Find code     Ctrl+Space  OpenGL reference':lab.title+'\n'+lab.description)+'\n\n'+(compiler.ready?readyHint:loadHint)+'\n');
  $('canvasSize').textContent='500 × 500';outputWidth=500;outputHeight=500;resetCanvas();
  if(!initial){
    setProgramUrl(lab);
    window.dispatchEvent(new CustomEvent('gllab:view',{detail:{view:'editor'}}));
  }
  draftChanged=source!==null;
  if(draftChanged)saveDraft();
  else if(draft)setSavedState(!sessionDrafts.has(lab.id));
  else{$('savedState').textContent='Ready to edit';$('savedState').dataset.ok='true';}
  updateBackupStatus();mirror.update();editor.scrollTo(0,0);
}
function updateLanguage(){editor.setOption('mode',$('language').value==='c'?'text/x-csrc':'text/x-c++src');updateFilename();}
// Console output is queued and written once per animation frame, so programs that print
// thousands of lines never force a full-text DOM rewrite per chunk.
const logLimit=50000,logQueue=[];let logFrame=0;
const readyHint='Compiler ready. Press Run or Ctrl+Enter.',loadHint='First use downloads about 25 MB plus the libraries your program needs.';
const stripAnsi=text=>String(text).replace(/\x1b\[[0-9;]*[A-Za-z]/g,'');
function trimLog(output){let excess=output.textContent.length-logLimit;while(excess>0&&output.firstChild){const node=output.firstChild,length=node.textContent.length;if(node.nodeType===Node.TEXT_NODE&&length>excess){node.deleteData(0,excess);break;}excess-=length;node.remove();}}
function flushLog(){
  if(logFrame){cancelAnimationFrame(logFrame);logFrame=0;}
  if(!logQueue.length)return;
  const output=$('consoleOutput'),stick=output.scrollHeight-output.scrollTop-output.clientHeight<48;
  for(const part of logQueue.splice(0)){if(typeof part==='string'&&output.lastChild?.nodeType===Node.TEXT_NODE)output.lastChild.appendData(part);else output.append(part);}
  trimLog(output);
  if(stick)output.scrollTop=output.scrollHeight;
}
function queueLog(part){logQueue.push(part);if(!logFrame)logFrame=requestAnimationFrame(()=>{logFrame=0;flushLog();});}
function appendLog(message){let text=stripAnsi(message);if(!text)return;if(typeof logQueue.at(-1)==='string')text=logQueue.pop()+text;queueLog(text.length>logLimit?text.slice(-logLimit):text);}
function resetLog(text=''){logQueue.length=0;if(logFrame){cancelAnimationFrame(logFrame);logFrame=0;}$('consoleOutput').textContent=text;lastDiagnostic='';}
// Compiler output: readable file names, no ANSI colour, no toolchain sanity checks or command dumps.
function cleanDiagnostics(message){
  const kept=[];
  for(let line of stripAnsi(message).replace(/\/working\/job-[^/\s:]+\/input\.(cpp|c)\b/g,'main.$1').replace(/([^\s/\\])((?:em\+\+|emcc|wasm-ld):)/g,'$1\n$2').split('\n')){
    if(/^\s*shared:INFO:/.test(line))continue;
    const dump=/^(em\+\+|emcc): error: '[^']*' failed(?: \(([^)]*)\))?/.exec(line);
    if(dump)line=`${dump[1]}: error: compilation failed${dump[2]?` (${dump[2]})`:''}`;
    else if(/^(?:em\+\+|emcc): error: '\//.test(line)&&line.length>160)continue;
    if(line.trim()&&line===kept.at(-1))continue;
    kept.push(line);
  }
  return kept.join('\n').replace(/\n{3,}/g,'\n\n').trim();
}
// main.cpp:L:C locations become buttons; the console's text content is unchanged.
function diagnosticNodes(text){
  const fragment=document.createDocumentFragment();let index=0;
  for(const match of text.matchAll(/\bmain\.(?:cpp|c):(\d+)(?::(\d+))?/g)){
    if(match.index>index)fragment.append(text.slice(index,match.index));
    const link=document.createElement('button');link.type='button';link.className='console-link';link.textContent=match[0];
    link.dataset.line=match[1];link.dataset.col=match[2]||'1';link.title=`Go to line ${match[1]}${match[2]?`, column ${match[2]}`:''}`;
    fragment.append(link);index=match.index+match[0].length;
  }
  if(index<text.length)fragment.append(text.slice(index));
  return fragment;
}
function appendDiagnostic(text){if(text)queueLog(diagnosticNodes(text));}
function jumpToSource(line,column){
  const target=Math.max(0,Math.min(editor.lineCount()-1,line-1)),ch=sourceColumn(editor.getLine(target),column);
  window.dispatchEvent(new CustomEvent('gllab:view',{detail:{view:'editor'}}));
  editor.setCursor({line:target,ch});editor.focus();
  requestAnimationFrame(()=>{editor.refresh();editor.scrollIntoView({line:target,ch},80);});
}
const blockingLoop=/while\s*\(\s*!\s*glfwWindowShouldClose|for\s*\(\s*;\s*;\s*\)/;
function failureHints(message,source,language,compileError){
  const hints=[];
  if(!compileError&&/failed to fetch|networkerror|load failed|cannot load .*HTTP|HTTP [45]\d\d/i.test(message)){
    hints.push('A compiler file could not be downloaded. Keep this tab open, check your connection and press Run again. You can still download your source with Ctrl+S.');
  }
  if(compileError&&(/'main' must return 'int'/.test(message)||language==='cpp'&&/\bvoid\s+main\s*\(/.test(source)))hints.push('Hint: C++ requires main to return int. Write int main() or int main(int argc, char** argv) instead of void main().');
  if(!compileError&&blockingLoop.test(source)&&/did not start|timed out|not respond/i.test(message))hints.push('Hint: main() may be stuck in a loop such as while (!glfwWindowShouldClose(window)) or for (;;). In the browser, each frame must return control: draw from glutDisplayFunc or glutIdleFunc, or keep the loop body short.');
  return hints;
}
function programHints(source){
  const mode=/glutInitDisplayMode\s*\(([^;]*)\)\s*;/.exec(source);
  return /glEnable\s*\(\s*GL_DEPTH_TEST\s*\)/.test(source)&&mode&&!/GLUT_DEPTH/.test(mode[1])?['Hint: glEnable(GL_DEPTH_TEST) needs a depth buffer. Add GLUT_DEPTH to glutInitDisplayMode(...); without it, depth testing may have no effect with desktop GLUT.']:[];
}
function clearErrors(){
  for(const line of errorLines){editor.removeLineClass(line,'background','compile-error-line');editor.removeLineClass(line,'gutter','compile-error-gutter');}
  errorLines=[];sourceErrors=[];errorIndex=0;$('errorBar').hidden=true;
}
function showError(index,jump=true){
  if(!sourceErrors.length)return;
  errorIndex=(index+sourceErrors.length)%sourceErrors.length;
  const {line,column,message}=sourceErrors[errorIndex];
  $('errorLocation').textContent='Line '+line;
  $('errorMessage').textContent=message;
  $('errorJump').title=message+' · Go to line '+line+', column '+column;
  const fix=sourceErrors[errorIndex].fix;
  $('fixError').hidden=!fix;
  if(fix)$('fixError').textContent=fix.label;
  $('errorIndex').textContent=(errorIndex+1)+'/'+sourceErrors.length;
  for(const id of ['errorIndex','prevError','nextError'])$(id).hidden=sourceErrors.length===1;
  $('errorBar').hidden=false;
  if(jump)jumpToSource(line,column);
}
function collectFixes(){
  const errors=sourceErrors;
  for(const error of errors){
    const text=editor.getLine(error.line-1);
    error.fix=suggestedEdit(text,error.column,error.message);
    if(error.fix||!/#\s*include\s*[<"](?:GL\/|OpenGL\/|GLUT\/|(?:free)?glut\.h)/i.test(lastCode))continue;
    const name=/^use of undeclared identifier '(gl\w{3,})'$/i.exec(error.message)?.[1];
    if(!name)continue;
    const from=sourceColumn(text,error.column),to=from+name.length;
    if(text.slice(from,to)!==name||!/^\s*\(/.test(text.slice(to)))continue;
    import('./gl-reference.js?v=1').then(({similarName})=>{
      if(errors!==sourceErrors)return;
      const value=similarName(name);
      if(!value)return;
      error.fix={from,to,value,label:'Use '+value};
      if(error===errors[errorIndex])showError(errorIndex,false);
    }).catch(()=>{});
  }
}
$('errorJump').onclick=()=>showError(errorIndex);
$('fixError').onclick=()=>{
  const error=sourceErrors[errorIndex];
  if(!error||editedSinceRun)return;
  const line=error.line-1;
  const fix=error.fix;
  if(!fix)return;
  insertCode(editor,fix.value,{line,ch:fix.from},{line,ch:fix.to});
  toast('Edited line '+error.line+'. Run again to check.');
};
$('prevError').onclick=()=>showError(errorIndex-1);
$('nextError').onclick=()=>showError(errorIndex+1);
document.addEventListener('keydown',e=>{
  if(e.key!=='F8'||!sourceErrors.length||document.querySelector('dialog[open]')||e.target===$('canvas'))return;
  e.preventDefault();
  const atCurrent=editor.hasFocus()&&editor.getCursor().line===sourceErrors[errorIndex].line-1;
  showError(e.shiftKey?errorIndex-1:atCurrent?errorIndex+1:errorIndex);
});
function markErrors(message){
  const marked=new Set();let count=0,first=-1;
  for(const match of stripAnsi(message).matchAll(/(?:playground|main|input|visitor)\.(?:cpp|c):(\d+)(?::(\d+))?: (?:fatal )?error:\s*([^\n]*)/g)){
    count++;const line=Number(match[1])-1;
    if(!(line>=0&&line<editor.lineCount()))continue;
    sourceErrors.push({line:line+1,column:Number(match[2]||1),message:match[3].trim()});
    if(first<0)first=line;
    if(marked.has(line))continue;marked.add(line);
    const handle=editor.addLineClass(line,'background','compile-error-line');editor.addLineClass(handle,'gutter','compile-error-gutter');errorLines.push(handle);
  }
  if(first>=0){collectFixes();showError(0,false);editor.scrollIntoView({line:first,ch:0},60);}
  return {count,first};
}
function errorSummary({count,first}){if(!count)return 'Compile failed. Check the console';return `${count} error${count===1?'':'s'}${first<0?'':count===1?` · line ${first+1}`:` · first on line ${first+1}`}`;}
function setBusy(value){busy=value;$('checkSetup').disabled=value;$('editorPane').setAttribute('aria-busy',String(value));$('runBtn').disabled=value;$('runBtn').querySelector('span').textContent=value?'Compiling…':'Run program';$('stopBtn').disabled=!value&&!active;$('progressTrack').hidden=!value;}
function handleFailure(error,token){
  if(token!==runToken)return;
  const compileError=Boolean(error.diagnostics),raw=error.diagnostics||error.message||String(error);
  const message=compileError?cleanDiagnostics(raw):stripAnsi(raw).trim();
  $('consoleOutput').classList.add('error');
  if(message&&message!==lastDiagnostic){lastDiagnostic=message;appendDiagnostic(message+'\n');}
  for(const hint of failureHints(message,lastCode,lastLanguage,compileError))appendLog(hint+'\n');
  if(editedSinceRun) $('statusText').textContent='Earlier build failed · run to update';
  else $('statusText').textContent=compileError?errorSummary(markErrors(message)):'Check the console';
  $('statusLed').className='status-led error';
  $('previousOutput').hidden=!$('canvasPlaceholder').hidden;
  if(stepReached<0)advanceBuild('start');
  finishBuild('error');
  active=false;setBusy(false);
  flushLog();$('consoleOutput').scrollTop=0;
  mirror.update();
  window.dispatchEvent(new CustomEvent('gllab:view',{detail:{view:'console'}}));
}
async function run(){
  if(busy)return;
  setupTest.cancel();
  placement.close();
  saveDraft();$('inputPanel').hidden=true;$('consoleOutput').hidden=false;$('inputToggle').setAttribute('aria-expanded','false');const source=editor.getValue();if(!source.trim()){toast('Write some code before running.');return;}
  let args;
  try {
    args=JSON.parse($('compilerFlags').value||'[]');
    if(!Array.isArray(args)||args.some(value=>typeof value!=='string'))throw new Error('Expected an array of strings.');
  } catch {
    const message='Build options must be a JSON array of strings, for example ["-O2"].';
    $('compilerFlags').setCustomValidity(message);
    $('compilerFlags').setAttribute('aria-invalid','true');
    if(!$('compilerOptionsDialog').open)$('compilerOptionsDialog').showModal();
    $('compilerFlags').focus();$('compilerFlags').reportValidity();toast(message);
    return;
  }
  window.dispatchEvent(new CustomEvent('gllab:view',{detail:{view:'output'}}));
  stop(false);const token=++runToken,language=$('language').value;let hadFrame=false,exitCode=null;clearErrors();lastCode=source;lastLanguage=language;editedSinceRun=false;
  $('previousOutput').hidden=!$('canvasPlaceholder').hidden;
  compiledArtifact=null;$('exportBuildBtn').disabled=true;resetLog();$('consoleOutput').classList.remove('error');setBusy(true);$('statusText').textContent='Preparing compiler';resetBuild('busy');advanceBuild('load');
  try{
    // Let compile() check the persistent artifact cache before starting a compiler worker.
    compiler.onProgress=message=>{
      if(token!==runToken)return;
      $('statusText').textContent=message;
      reportProgress(message);
    };
    const starterBuild=!args.length&&isStarter(source,language);
    const result=await compiler.compile(source,{language,args,readStarter:starterBuild?readStarter:undefined});
    if(token!==runToken)return;
    compiledArtifact=result.artifact||result.wasm;$('exportBuildBtn').disabled=false;advanceBuild('start',.5);
    const diagnostics=result.diagnostics?cleanDiagnostics(result.diagnostics):'';
    appendDiagnostic(diagnostics&&diagnostics+'\n');
    const cached=result.stats?.cacheHit;
    appendLog(cached==='starter'?'Loaded the compiled starter.\n':cached?'Reused a matching build.\n':`Compiled in ${(result.elapsedMs/1000).toFixed(2)} s.\n`);
    for(const hint of programHints(source))appendLog(`${hint}\n`);
    resetCanvas();const canvas=$('canvas');
    runner=new Runner(canvas,{
      stdout:text=>{if(token===runToken)appendLog(text);},
      onResize:size=>{if(token!==runToken)return;outputWidth=size.width;outputHeight=size.height;$('canvasSize').textContent=`${size.width} × ${size.height}`;$('canvasMount').style.aspectRatio=`${size.width}/${size.height}`;canvas.style.aspectRatio=`${size.width}/${size.height}`;$('canvasMount').style.setProperty('--canvas-ratio',size.width/size.height);mirror.update();},
      onFrame:()=>{
        if(token!==runToken)return;
        frameRevision++;
        if(hadFrame){mirror.frameReady();return;}
        hadFrame=true;
        $('canvasPlaceholder').hidden=true;
        $('previousOutput').hidden=!editedSinceRun;
        $('snapshotBtn').disabled=false;
        inspector.ready(source);
        mirror.frameReady();
        window.dispatchEvent(new CustomEvent('gllab:frame'));
      },
      onDiagnostic:message=>{if(token!==runToken)return;const text=`Graphics: ${stripAnsi(message).trim()}`;if(text===lastDiagnostic)return;lastDiagnostic=text;appendLog(`${text}\n`);},
      onError:message=>handleFailure(new Error(message),token),
      onTitle:title=>{if(token!==runToken)return;$('windowTitle').textContent=title;$('windowTitle').title=title;canvas.setAttribute('aria-label',`${title}. Click to focus for keyboard and mouse interaction.`);mirror.update();},
      onMenu:menu=>{if(token===runToken){showMenu(menu);mirror.menu(menu);}},
      onLoopEnd:()=>{if(token!==runToken)return;active=false;if(exitCode===null){$('statusText').textContent='Finished (0)';$('statusLed').className='status-led';}setBusy(false);mirror.update();},
      onExit:code=>{if(token!==runToken)return;exitCode=Number.isFinite(Number(code))?Number(code):0;appendLog(`\nProgram exited with code ${exitCode}.\n`);$('statusText').textContent=`Exited (${exitCode})`;$('statusLed').className=exitCode===0?'status-led':'status-led error';active=false;setBusy(false);mirror.update();}
    });
    attachCanvasEvents(canvas);active=true;$('statusText').textContent='Starting program';setBusy(false);$('stopBtn').disabled=false;
    const started=await runner.run(result.artifact||result.wasm,{stdin:$('stdin').value});if(token!==runToken)return;
    active=Boolean(started.active)&&exitCode===null;finishBuild(active?'running':'done');
    if(active||Number(exitCode??started.exitCode??0)===0)rememberVersion(current.id,'run',{...snapshot(source,language),stem:current===custom?personalStem:undefined});
    if(cached&&!compiler.ready) schedulePrewarm();
    if(active){$('statusText').textContent=editedSinceRun?'Edited · run to update':'Running';$('statusLed').className='status-led running';appendLog('Program started. Click the canvas for keyboard and mouse controls.\n');}
    else{
      // A clean exit stays neutral; a nonzero exit reported by onExit is not overwritten.
      if(exitCode===null){const code=Number(started.exitCode??0);$('statusText').textContent=`Finished (${code})`;$('statusLed').className=code?'status-led error':'status-led';appendLog('Program finished.\n');}
      // Console-only programs: show their printf/cout output instead of an empty canvas.
      if(!hadFrame)window.dispatchEvent(new CustomEvent('gllab:view',{detail:{view:'console'}}));
    }
    mirror.update();
  }catch(error){handleFailure(error,token);}finally{if(token===runToken)setBusy(false);}
}
function stop(log=true){runToken++;if(busy)compiler.stop();runner?.stop();runner=null;active=false;inspector.reset();$('snapshotBtn').disabled=true;setBusy(false);resetBuild();$('canvasMenu').hidden=true;$('statusLed').className='status-led';if(log){$('statusText').textContent='Stopped';appendLog('\nStopped. Download or copy important code to keep it.\n');}mirror.update();}
function resetCanvas(){
  inspector.reset();
  $('previousOutput').hidden=true;
  $('canvasPlaceholder').hidden=false;
  $('snapshotBtn').disabled=true;
  outputGeneration++;$('windowTitle').textContent='Graphics output';$('windowTitle').removeAttribute('title');const old=$('canvas');const canvas=document.createElement('canvas');canvas.id='canvas';canvas.width=500;canvas.height=500;canvas.tabIndex=0;canvas.setAttribute('aria-label','OpenGL graphics output');old.replaceWith(canvas);outputWidth=500;outputHeight=500;$('canvasSize').textContent='500 × 500';$('canvasMount').style.aspectRatio='1';$('canvasMount').style.setProperty('--canvas-ratio',1);mirror.update();}
function attachCanvasEvents(canvas){bindCanvasInput(canvas,event=>runner?.handleEvent(event),{pointerDown:()=>{$('canvasMenu').hidden=true;},editorShortcuts:true});}
function showMenu(menu){const popup=$('canvasMenu');popup.replaceChildren();for(const item of menu.items){const button=document.createElement('button');button.textContent=item.label+(item.sub?' >':'');button.setAttribute('role','menuitem');button.addEventListener('click',()=>{if(item.sub){runner?.handleEvent({type:'menuOpen',menu:item.sub,x:menu.x,y:menu.y});}else{runner?.handleEvent({type:'menu',menu:menu.menu,value:item.value});popup.hidden=true;$('canvas').focus();}});popup.append(button);}popup.setAttribute('role','menu');const canvas=$('canvas').getBoundingClientRect(),surround=$('canvasSurround').getBoundingClientRect();popup.style.left=`${Math.max(5,Math.min(surround.width-170,canvas.left-surround.left+menu.x/outputWidth*canvas.width))}px`;popup.style.top=`${Math.max(5,Math.min(surround.height-180,canvas.top-surround.top+menu.y/outputHeight*canvas.height))}px`;popup.hidden=false;popup.querySelector('button')?.focus();}
function downloadBlob(blob,name){const url=URL.createObjectURL(blob);const link=document.createElement('a');link.href=url;link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
function markRetained(target){const kept=snapshot(target.value.code,target.value.language);if(target.lab===current){retained=kept;draftChanged=true;saveDraft();}else{const draft=readDraft(target.lab);if(draft&&sameSnapshot(draft,target.value))write(storageKey(target.lab.id),JSON.stringify({...draft,retained:kept}));}}
function backupTarget(){return {lab:current,value:sourceSnapshot()};}
function downloadTarget(target){const name=filename(target.lab,target.value.language,target.value.stem);try{downloadBlob(new Blob([target.value.code],{type:'text/plain;charset=utf-8'}),name);markRetained(target);toast('Source download requested. Keep the downloaded file.');return true;}catch{toast('Download failed. Copy your code to keep it.');return false;}}
function downloadSource(){saveDraft();downloadTarget(backupTarget());}
async function copyTarget(target){const copied=await copySource(target.value.code);if(copied){markRetained(target);toast('Code copied. Paste it into a file to keep it.');}else toast('Copy was blocked. Select your code and copy it manually, or download it.');return copied;}
function copyCode(){return copyTarget(backupTarget());}
function guardReplacement(target,message){if(!needsBackup(target.value,originalSnapshot(target.lab),target.lab===current?retained:readDraft(target.lab)?.retained))return Promise.resolve(true);$('replaceTitle').textContent='Keep a copy before replacing your code';$('replaceMessage').textContent=message;replacement=target;$('replaceDialog').showModal();return new Promise(resolve=>{replacement.resolve=resolve;});}
function finishReplacement(confirmed){const pending=replacement;replacement=null;$('replaceDialog').close();pending?.resolve?.(confirmed);}
$('runBtn').addEventListener('click',run);$('stopBtn').addEventListener('click',()=>stop());
$('language').addEventListener('change',()=>{updateLanguage();sourceChanged();saveDraft();});$('downloadBtn').addEventListener('click',downloadSource);$('copyBtn').addEventListener('click',copyCode);$('popoutBtn').addEventListener('click',()=>mirror.open());
$('fileTab').onclick=()=>{
  $('nameInput').value=personalStem;
  $('nameInput').setCustomValidity('');
  $('fileExtension').textContent=$('language').value==='c'?'.c':'.cpp';
  $('nameDialog').showModal();
  $('nameInput').select();
};
$('closeName').onclick=()=>$('nameDialog').close();
$('nameInput').oninput=()=>$('nameInput').setCustomValidity('');
$('nameForm').onsubmit=event=>{
  event.preventDefault();
  const stem=cleanStem($('nameInput').value);
  if(!stem){
    $('nameInput').setCustomValidity('Enter a valid file name without path separators or reserved characters.');
    $('nameInput').reportValidity();
    return;
  }
  personalStem=stem;
  updateFilename();
  draftChanged=true;
  saveDraft();
  $('nameDialog').close();
  toast('Downloads will use '+filename());
};
async function replaceProgram(source,language,importName){
  const draft=current===custom?sourceSnapshot():readDraft(custom);
  const same=draft&&sameSnapshot(draft,snapshot(source,language));
  if(draft&&!same){
    const message='This will replace your personal program. Keep a copy before continuing.';
    if(!await guardReplacement({lab:custom,value:draft},message))return false;
    rememberVersion(custom.id,'previous',draft);
  }
  selectLab(custom,{source,language,fromFile:Boolean(importName),stem:importName||'my-program'});
  editor.focus();
  return true;
}
$('newBtn').addEventListener('click',()=>{
  $('newLanguage').value=$('language').value;
  $('newDialog').showModal();
});
$('closeNew').onclick=()=>$('newDialog').close();
$('newDialog').querySelector('.starter-list').addEventListener('click',async event=>{
  const button=event.target.closest('[data-start]');
  if(!button)return;
  const language=$('newLanguage').value;
  $('newDialog').close();
  await replaceProgram(newSource(button.dataset.start,language),language);
});
document.querySelector('.skip-link').addEventListener('click',event=>{event.preventDefault();$('main').focus();});
$('lessonToggle').addEventListener('click',()=>{const open=$('lessonNotes').hidden;$('lessonNotes').hidden=!open;$('lessonToggle').setAttribute('aria-expanded',String(open));editor.refresh();});
$('clearConsole').addEventListener('click',()=>{resetLog();$('consoleOutput').classList.remove('error');mirror.update();});
$('consoleOutput').addEventListener('click',e=>{const link=e.target.closest?.('.console-link');if(link)jumpToSource(Number(link.dataset.line),Number(link.dataset.col));});
$('importBtn').addEventListener('click',()=>$('fileInput').click());$('fileInput').addEventListener('change',async e=>{const file=e.target.files[0];if(!file)return;try{if(file.size>1024*1024){toast('Please open a source file smaller than 1 MB.');return;}const source=await file.text(),language=/\.c$/i.test(file.name)?'c':'cpp';if(await replaceProgram(source,language,file.name))toast(`Opened ${file.name}`);}catch{toast('This file could not be opened. Your current code is still here.');}finally{e.target.value='';}});
$('resetBtn').addEventListener('click',()=>$('resetDialog').showModal());$('cancelReset').addEventListener('click',()=>$('resetDialog').close());$('confirmReset').addEventListener('click',()=>{const value=sourceSnapshot();
  if(value.code!==current.code)rememberVersion(current.id,'previous',value);
  const language=current===custom?value.language:'cpp';
  $('resetDialog').close();
  selectLab(current,{source:current.code,language});
  toast(current.id==='custom'?'Starter program restored.':'Original example restored.');});
$('resetDownloadBtn').addEventListener('click',downloadSource);$('resetCopyBtn').addEventListener('click',copyCode);
$('replaceDownloadBtn').addEventListener('click',()=>{if(replacement)downloadTarget(replacement);});$('replaceCopyBtn').addEventListener('click',()=>{if(replacement)copyTarget(replacement);});$('cancelReplace').addEventListener('click',()=>finishReplacement(false));$('confirmReplace').addEventListener('click',()=>finishReplacement(true));$('replaceDialog').addEventListener('cancel',e=>{e.preventDefault();finishReplacement(false);});
$('helpBtn').onclick=()=>{$('guideDialog').showModal();$('guideDialog').scrollTop=0;};
$('shortcutsBtn').onclick=()=>{
  $('guideDialog').showModal();
  $('shortcutTitle').focus();
  $('shortcutTitle').scrollIntoView({block:'start'});
};
$('closeGuide').onclick=()=>$('guideDialog').close();
for(const id of ['guideDialog','resetDialog','compilerOptionsDialog','newDialog','versionsDialog','referenceDialog','nameDialog'])$(id).addEventListener('click',e=>{if(e.target===$(id)){const r=$(id).getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)$(id).close();}});
$('fontDown').addEventListener('click',()=>changeFont(-1));$('fontUp').addEventListener('click',()=>changeFont(1));function changeFont(delta){fontSize=Math.max(11,Math.min(22,fontSize+delta));editor.getWrapperElement().style.fontSize=`${fontSize}px`;write('gllab:fontSize',String(fontSize));editor.refresh();toast(`Code size ${fontSize} px`);}
$('wrapBtn').addEventListener('click',()=>{const on=!preferredWrap;setWrap(on);write('gllab:wrap',String(on));editor.refresh();toast(on?($('editorHost').clientWidth<360?'Wrap enabled for wider panes. Narrow panes scroll sideways.':'Long lines wrap.'):'Long lines scroll sideways.');});
$('fullscreenBtn').addEventListener('click',async()=>{try{if(document.fullscreenElement)await document.exitFullscreen();else await $('canvasSurround').requestFullscreen();}catch{toast('Fullscreen is unavailable in this browser.');}});
$('snapshotBtn').addEventListener('click',async()=>{if(!runner){toast('Run a graphics program before saving an image.');return;}try{const blob=await runner.snapshot();downloadBlob(blob,filename().replace(/\.(cpp|c)$/,'.png'));toast('Graphics image downloaded.');}catch(error){toast(error.message);}});
document.addEventListener('keydown',e=>{
  const shortcut=(e.ctrlKey||e.metaKey)&&!e.altKey;
  if(shortcut&&e.key==='Enter'){
    if(e.defaultPrevented)return;e.preventDefault();
    const dialog=document.querySelector('dialog[open]');
    if(dialog){if(dialog.id!=='compilerOptionsDialog')return;dialog.close();}
    if(!busy)run();return;
  }
  if(shortcut&&(e.key.toLowerCase()==='s'||e.code==='KeyS')){if(e.defaultPrevented)return;e.preventDefault();if(replacement)downloadTarget(replacement);else downloadSource();return;}
  if(e.key==='Escape'){if(!$('canvasMenu').hidden){$('canvasMenu').hidden=true;$('canvas').focus();}if($('sidebar').contains(e.target))setLibraryVisible(false);}
});
$('canvasMenu').addEventListener('keydown',e=>{
  if(!['ArrowDown','ArrowUp','Home','End'].includes(e.key))return;
  const items=Array.from($('canvasMenu').querySelectorAll('button'));if(!items.length)return;
  const index=items.indexOf(document.activeElement),next={ArrowDown:index+1,ArrowUp:index<0?items.length-1:index-1,Home:0,End:items.length-1}[e.key];
  e.preventDefault();items[(next+items.length)%items.length].focus();
});
document.addEventListener('pointerdown',e=>{if(!$('canvasMenu').contains(e.target)&&e.target!==$('canvas'))$('canvasMenu').hidden=true;if(!$('sidebar').hidden&&matchMedia('(max-width: 760px)').matches&&performance.now()-libraryOpenedAt>300&&!$('sidebar').contains(e.target))setLibraryVisible(false);});
window.addEventListener('beforeunload',e=>{saveDraft();if(hasUnbackedWork()){e.preventDefault();e.returnValue='';}});
window.addEventListener('pagehide',()=>{saveDraft();setLibraryVisible(false);});
document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden')saveDraft();});
function followProgramLink(initial = false) {
  const hash = location.hash;
  const legacy = hash.startsWith('#lab=');
  if (!initial && hash && hash !== '#snake' && !legacy) return;
  const lab = hash === '#snake' || hash === '#lab=17' ? snake : custom;
  setLibraryVisible(false);
  if (initial || current !== lab) selectLab(lab, {initial});
  if (legacy) setProgramUrl(lab);
}
followProgramLink(true);
window.addEventListener('hashchange', () => followProgramLink());
loadCatalogForSavedDrafts();
window.addEventListener('storage', loadCatalogForSavedDrafts);

document.addEventListener('keydown', event => {
  if (document.querySelector('dialog[open]') || event.code !== 'Digit7' || !event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey) return;
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat) setLibraryVisible($('sidebar').hidden);
}, true);

// Three-finger horizontal swipe on touch devices toggles the library without affecting scrolling.
let librarySwipe = null;
document.addEventListener('touchstart', event => {
  if (event.touches.length !== 3) {
    if (event.touches.length > 3) librarySwipe = null;
    return;
  }
  librarySwipe = {
    started: performance.now(),
    points: Array.from(event.touches, t => ({id: t.identifier, x: t.clientX, y: t.clientY})),
    matched: false
  };
}, {passive: true});
document.addEventListener('touchmove', event => {
  if (!librarySwipe) return;
  if (event.touches.length !== 3 || performance.now() - librarySwipe.started > 1500) {
    librarySwipe = null;
    return;
  }
  const moves = librarySwipe.points.map(start => {
    const touch = Array.from(event.touches).find(t => t.identifier === start.id);
    return touch ? {x: touch.clientX - start.x, y: touch.clientY - start.y} : null;
  });
  if (moves.some(move => !move)) { librarySwipe = null; return; }
  const direction = Math.sign(moves[0].x);
  if (!direction) return;
  librarySwipe.matched = moves.every(move =>
    Math.abs(move.x) >= 45 &&
    Math.sign(move.x) === direction &&
    Math.abs(move.y) <= 80 &&
    Math.abs(move.x) >= Math.abs(move.y) * 1.25
  );
}, {passive: true});
document.addEventListener('touchend', event => {
  if (!document.querySelector('dialog[open]') && librarySwipe?.matched && performance.now() - librarySwipe.started <= 1500) {
    librarySwipe = null;
    setLibraryVisible($('sidebar').hidden);
    return;
  }
  if (event.touches.length < 3) librarySwipe = null;
}, {passive: true});
document.addEventListener('touchcancel', () => { librarySwipe = null; }, {passive: true});

$('stdin').addEventListener('input',()=>{$('inputState').hidden=!$('stdin').value.trim();});
$('inputToggle').addEventListener('click',()=>{const open=$('inputPanel').hidden;$('inputPanel').hidden=!open;$('consoleOutput').hidden=open;$('inputToggle').setAttribute('aria-expanded',String(open));if(open)$('stdin').focus();});

$('compilerOptionsBtn').addEventListener('click',()=>{if(!$('compilerOptionsDialog').open)$('compilerOptionsDialog').showModal();});
$('closeCompilerOptions').addEventListener('click',()=>$('compilerOptionsDialog').close());
$('exportBuildBtn').addEventListener('click',()=>{
  const files=compiledArtifact?.files;
  if(!files?.length){toast('Compile your program before exporting a build.');return;}
  for(const file of files)downloadBlob(new Blob([file.bytes]),file.path.split('/').pop());
  toast('Build downloads requested. Keep the JavaScript and Wasm files together.');
});

$('compilerFlags').addEventListener('input',()=>{$('compilerFlags').setCustomValidity('');$('compilerFlags').removeAttribute('aria-invalid');});

// Once the page is idle, load the compiler quietly so the first Run starts sooner.
// Status and console stay unchanged until the visitor runs something.
function prewarmCompiler(){
  const connection=navigator.connection;
  if(setupTest.active)return;
  if(compiler.ready||compiler.initializing||busy||connection?.saveData||/(^|-)2g$/.test(connection?.effectiveType||''))return;
  if(lastCode&&$('buildSteps').dataset.phase==='idle')return;
  compiler.onProgress=()=>{};
  let task;
  try{task=compiler.prewarm?compiler.prewarm():compiler.init(()=>{});}catch{return;}
  Promise.resolve(task).then(()=>{
    if(!compiler.ready||busy||lastCode||logQueue.length)return;
    const output=$('consoleOutput');
    if(output.textContent.includes(loadHint)){output.textContent=output.textContent.replace(loadHint,readyHint);mirror.update();}
  },()=>{});
}
function schedulePrewarm(){setTimeout(()=>{if(window.requestIdleCallback)requestIdleCallback(prewarmCompiler,{timeout:4000});else prewarmCompiler();},800);}
if(document.readyState==='complete')schedulePrewarm();else window.addEventListener('load',schedulePrewarm,{once:true});
