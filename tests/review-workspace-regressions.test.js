import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { TextEditHistory, editInputGroup } from '../public/src/edit-history.js';
import { collectPaneIds } from '../public/src/layout.js';
import { collectPaneDescriptors, mapLayoutPaneIds } from '../public/src/workspace-model.js';

const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
function section(start, end) {
  const offset = source.indexOf(start);
  assert.ok(offset >= 0, start);
  const stop = source.indexOf(end, offset);
  assert.ok(stop > offset, end);
  return source.slice(offset, stop);
}

function workspaceContext(api) {
  const state = {projectPath: 'A', defaultCwd: 'A', panes: new Map(), layout: {type:'leaf',paneId:'a1'}, prevStatus: new Map(), workspaceLayouts: {}};
  const ctx = vm.createContext({
    state, Map, Set, restoringProjectWorkspaces: new Set(),
    normalizeProjectKey: value => String(value || '').toLowerCase(),
    paneBelongsToProject: (pane, target) => pane.projectPath === target,
    activePanes: () => [...state.panes.values()].filter(pane => pane.projectPath === state.projectPath),
    activePaneIds: () => [...state.panes.values()].filter(pane => pane.projectPath === state.projectPath).map(pane => pane.id),
    window: {confirm: () => true}, apiFetch: (...args) => api(...args),
    removePaneLocally: id => state.panes.delete(id), upsertPane: pane => state.panes.set(pane.id, pane),
    mapLayoutPaneIds: (layout, ids) => ({type:'leaf',paneId:ids.values().next().value}), reconcileLayout: layout => layout,
    renderWorkspace() {}, focusTerminal() {}, savePrefsNow() {}, scheduleWorkspaceSync() {},
    showToast() {}, clearPendingSpawn() {}, uniqueStrings: values => [...new Set(values)],
  });
  vm.runInContext(section('async function restoreProjectWorkspacePanes(', 'function applyTerminalOptions('), ctx);
  vm.runInContext(section('async function closeAllPanesForTemplate(', 'function finishTemplateLayout('), ctx);
  return {ctx, state};
}

const saved = {panes:[{id:'saved-a',cwd:'A',adapterId:'shell'}],layout:{type:'leaf',paneId:'saved-a'}};

test('stale restore actions never close the newly selected project panes', async () => {
  const calls = [];
  const {ctx, state} = workspaceContext(async (...args) => calls.push(args));
  state.projectPath = 'B'; state.panes.set('b1',{id:'b1',projectPath:'B'});
  assert.equal(await ctx.restoreProjectWorkspacePanes(saved, 'A'), false);
  assert.equal(calls.length, 0); assert.ok(state.panes.has('b1'));
});

test('switching projects during restore stops subsequent closes and preserves the new layout', async () => {
  const calls = []; let release;
  const {ctx, state} = workspaceContext(async (url, options) => {
    calls.push({url,options}); await new Promise(resolve => {release=resolve;}); return {};
  });
  state.panes.set('a1',{id:'a1',projectPath:'A'}); state.panes.set('a2',{id:'a2',projectPath:'A'});
  const restoring = ctx.restoreProjectWorkspacePanes(saved, 'A');
  assert.equal(await ctx.restoreProjectWorkspacePanes(saved, 'A'), false, 'duplicate restore is ignored');
  state.projectPath='B'; const layout={type:'leaf',paneId:'b1'}; state.layout=layout;
  state.panes.set('b1',{id:'b1',projectPath:'B'}); release();
  assert.equal(await restoring,false); assert.equal(calls.length,1);
  assert.ok(state.panes.has('a2')); assert.ok(state.panes.has('b1')); assert.equal(state.layout,layout);
});

test('restore completes normally and clears its operation guard', async () => {
  const calls=[]; const {ctx,state}=workspaceContext(async (url,options)=> {
    calls.push({url,options}); return {pane:{id:'a2',projectPath:'A'}};
  });
  state.panes.set('a1',{id:'a1',projectPath:'A'});
  assert.equal(await ctx.restoreProjectWorkspacePanes(saved,'A'),true);
  assert.equal(calls[0].options.body.projectPath,'A'); assert.equal(calls[1].options.method,'DELETE');
  assert.ok(state.panes.has('a2')); assert.equal(state.layout.paneId,'a2');
  assert.equal(ctx.restoringProjectWorkspaces.size,0);
});

test('ordinary shell cancellation and failed launches leave the original pane intact', async () => {
  const calls = [];
  const { ctx, state } = workspaceContext(async (url, options) => {
    calls.push(options.method);
    throw new Error('spawn failed');
  });
  state.panes.set('a1', { id: 'a1', projectPath: 'A', running: true });
  ctx.window.confirm = () => false;
  assert.equal(await ctx.restoreProjectWorkspacePanes(saved, 'A'), false);
  assert.deepEqual(calls, []);
  ctx.window.confirm = () => true;
  assert.equal(await ctx.restoreProjectWorkspacePanes(saved, 'A'), false);
  assert.deepEqual(calls, ['POST']);
  assert.ok(state.panes.has('a1'));
});

test('partial restore survives reload, blocks autosave and retries only missing panes', async () => {
  const calls = [];
  const storage = new Map();
  const { ctx, state } = workspaceContext(async (url, options) => {
    calls.push(options.method);
    if (calls.length === 2) throw new Error('spawn failed');
    return { pane: { id: 'live' + calls.length, projectPath: 'A' } };
  });
  Object.assign(ctx, { workspaceSyncQueue: Promise.resolve(), projectWorkspacePayload: () => saved,
    localStorage: { getItem: k => storage.get(k), setItem: (k,v) => storage.set(k,v), removeItem: k => storage.delete(k) } });
  vm.runInContext(section('function persistProjectWorkspaceNow(', 'function scheduleWorkspaceSync('), ctx);
  state.ready = true;
  const snapshot = { ...saved, updatedAt: 123, panes: [...saved.panes, { id: 'second', cwd: 'A' }] };
  assert.equal(await ctx.restoreProjectWorkspacePanes(snapshot, 'A'), false);
  delete state.pendingRestores;
  await ctx.persistProjectWorkspaceNow('A', { allowEmpty: true });
  assert.equal(await ctx.restoreProjectWorkspacePanes(snapshot, 'A'), true);
  await ctx.persistProjectWorkspaceNow('A');
  assert.deepEqual(calls, ['POST','POST','POST','PUT']);
  assert.equal(storage.size, 0);
});

test('restore forwards the saved remote target when recreating a pane', async () => {
  const remote = {
    kind: 'ssh',
    host: 'example.com',
    user: 'deploy',
    port: 2222,
    identityFile: '',
    cwd: '/srv/app',
  };
  const calls = [];
  const { ctx, state } = workspaceContext(async (url, options) => {
    calls.push({ url, options });
    return { pane: { id: 'a2', projectPath: 'A', remote } };
  });
  state.panes.set('a1', { id: 'a1', projectPath: 'A' });
  const remoteSaved = {
    panes: [{ id: 'saved-a', cwd: 'A', adapterId: 'shell', remote }],
    layout: { type: 'leaf', paneId: 'saved-a' },
  };
  assert.equal(await ctx.restoreProjectWorkspacePanes(remoteSaved, 'A'), true);
  const spawn = calls.find((call) => call.options.method === 'POST');
  assert.deepEqual(spawn.options.body.remote, remote);
});

test('a restore response after switching projects tracks its pane without replacing the new layout', async () => {
  let release;
  const {ctx,state}=workspaceContext(async ()=>new Promise(resolve=>{release=()=>resolve({pane:{id:'a2',projectPath:'A'}});}));
  const restoring=ctx.restoreProjectWorkspacePanes(saved,'A');
  state.projectPath='B';const layout={type:'leaf',paneId:'b1'};state.layout=layout;
  state.panes.set('b1',{id:'b1',projectPath:'B'});release();
  assert.equal(await restoring,false);assert.equal(state.layout,layout);
  assert.ok(state.panes.has('a2'));assert.ok(state.panes.has('b1'));
});

test('late Codex discovery saves the background project without replacing its layout or disturbing active sync', async () => {
  const writes = [];
  const { ctx, state } = workspaceContext(async (url, options) => writes.push(options.body));
  let scheduled = 0;
  Object.assign(ctx, {
    collectPaneIds, collectPaneDescriptors, mapLayoutPaneIds, workspaceSyncQueue: Promise.resolve(),
    paneProjectTarget: (pane) => pane.projectPath,
    paneBelongsToProject: (pane, target = state.projectPath) => pane.projectPath === target,
    scheduleWorkspaceSync: () => scheduled++,
  });
  vm.runInContext(section('function projectWorkspacePayload(', 'function scheduleWorkspaceSync('), ctx);
  state.ready = true;
  state.workspaceLayouts.b = {
    layout: { type: 'split', dir: 'row', ratio: 0.4, a: { type: 'leaf', paneId: 'b1' }, b: { type: 'leaf', paneId: 'b2' } },
    focusedPaneId: 'b2', shellProfileId: 'saved-shell',
  };
  const prev = { id: 'b1', projectPath: 'B', cwd: 'B', requestedAdapterId: 'codex' };
  const meta = { ...prev, agentSession: { agent: 'codex', id: 'thread-b' } };
  state.panes.set('b1', meta);
  ctx.syncCodexSessionChange(prev, meta);
  await ctx.workspaceSyncQueue;
  assert.equal(writes.length, 0, 'partial background layout must not overwrite snapshot');
  state.panes.set('b2', { id: 'b2', projectPath: 'B', cwd: 'B', requestedAdapterId: 'shell' });
  ctx.syncCodexSessionChange(prev, meta);
  ctx.syncCodexSessionChange(meta, { ...meta, agentSession: null, resumeSession: meta.agentSession });
  await ctx.workspaceSyncQueue;
  assert.equal(scheduled, 0);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, 'B');
  assert.deepEqual(writes[0].layout, state.workspaceLayouts.b.layout);
  assert.equal(writes[0].focusedPaneId, 'b2');
  assert.equal(writes[0].shellProfileId, 'saved-shell');
  assert.equal(writes[0].panes[0].resumeSession.id, 'thread-b');
  state.projectPath = 'B';
  ctx.syncCodexSessionChange(prev, meta);
  assert.equal(scheduled, 1);
});

test('workspace snapshots are not overwritten by intermediate restore states', async () => {
  const calls=[];const {ctx,state}=workspaceContext(async(url,options)=>{calls.push(options.body);return {};});
  state.ready=true;
  ctx.projectWorkspacePayload=()=>({path:'A',panes:[{id:'intermediate'}]});
  ctx.workspaceSyncQueue=Promise.resolve();
  vm.runInContext(section('function persistProjectWorkspaceNow(', 'function scheduleWorkspaceSync('),ctx);
  ctx.restoringProjectWorkspaces.add('a');
  await ctx.persistProjectWorkspaceNow('A');assert.equal(calls.length,0);
  ctx.restoringProjectWorkspaces.delete('a');
  await ctx.persistProjectWorkspaceNow('A');assert.equal(calls.length,1);
});

test('restore stops on non-404 close errors and keeps the pane visible', async () => {
  const calls=[];const {ctx,state}=workspaceContext(async (url,options)=> {calls.push(options.method);if (options.method === 'POST') return {pane:{id:'a2',projectPath:'A'}};throw Object.assign(new Error('unavailable'),{status:503});});
  state.panes.set('a1',{id:'a1',projectPath:'A'});
  assert.equal(await ctx.restoreProjectWorkspacePanes(saved,'A'),false);
  assert.deepEqual(calls,['POST','DELETE']); assert.ok(state.panes.has('a1'));
});

test('template replacement keeps failed closes visible and treats only 404 as already closed', async () => {
  let status=503;const {ctx,state}=workspaceContext(async ()=>{throw Object.assign(new Error('failed'),{status});});
  state.panes.set('a1',{id:'a1',projectPath:'A'}); const layout=state.layout;
  await assert.rejects(ctx.closeAllPanesForTemplate(),err=>err.status===503);
  assert.ok(state.panes.has('a1'));assert.equal(state.layout,layout);
  status=404;await ctx.closeAllPanesForTemplate();
  assert.equal(state.panes.size,0);assert.equal(state.layout,null);
});

test('failed template rollback keeps an unclosed spawned pane in client state', async () => {
  let posts=0;const {ctx,state}=workspaceContext(async (url,options)=>{
    if(options.method==='DELETE')throw Object.assign(new Error('cleanup failed'),{status:503});
    if(++posts===1)return {pane:{id:'a2',projectPath:'A',status:'idle'}};
    throw new Error('spawn failed');
  });
  await assert.rejects(ctx.spawnTemplatePanes([{cwd:'A'},{cwd:'A'}]),/清理窗格失败/);
  assert.ok(state.panes.has('a2'));
});

test('template replacement stops closing panes after switching projects', async () => {
  const calls=[];const {ctx,state}=workspaceContext(async(url)=>{calls.push(url);state.projectPath='B';return {};});
  state.panes.set('a1',{id:'a1',projectPath:'A'});state.panes.set('a2',{id:'a2',projectPath:'A'});
  state.panes.set('b1',{id:'b1',projectPath:'B'});
  await assert.rejects(ctx.closeAllPanesForTemplate('A'),/工程已切换/);
  assert.equal(calls.length,1);assert.ok(state.panes.has('a2'));assert.ok(state.panes.has('b1'));
});

function editorContext() {
  const elements=new Map();
  class Element {
    constructor(){this.listeners={};this.value='';this.classList={add(){},remove(){}};this.isConnected=true;}
    addEventListener(name,fn){this.listeners[name]=fn;}
    focus(){} setSelectionRange(){}
    set innerHTML(value){
      this.html=value;
      if(this.isBody){if(this.textarea)this.textarea.isConnected=false;this.textarea=value.includes('<textarea')?new Element():null;}
    }
    querySelector(sel){if(this.isBody){if(sel==='#file-edit-content')return this.textarea;if(sel==='.file-preview-line.is-target')return null;}return elements.get(sel)||null;}
  }
  for(const id of ['file-preview-body','file-preview-open','file-preview-edit','file-preview-undo','file-preview-redo','file-preview-save','file-preview-cancel','file-edit-hint','file-edit-error','file-edit-conflict'])elements.set('#'+id,new Element());
  const body=elements.get('#file-preview-body');body.isBody=true;const requests=[];let finishSave;let modalOptions;
  const ctx=vm.createContext({state:{projectPath:'A'},TextEditHistory,editInputGroup,setTimeout,clearTimeout,
    modalHeader:()=>'',projectNameOf:x=>x,formatFileSize:String,esc:String,showToast(){},
    normalizeTextForEditor:x=>String(x??''),applyTextLineEnding:x=>x,detectTextLineEnding:()=>String.fromCharCode(10),
    openModal:options=>{modalOptions=options;options.onMount(new Element(),()=>{});},
    apiFetch:async(url,options)=>{
      if(!options)return {content:'base',hash:'h1',size:4};
      requests.push(options.body);return new Promise(resolve=>{finishSave=()=>resolve({hash:'h'+(requests.length+1),size:options.body.content.length});});
    }
  });
  vm.runInContext(section('function openFilePreviewModal(', 'function openQuickOpenModal('),ctx);
  return {ctx,elements,body,requests,finish:()=>finishSave(),guard:()=>modalOptions.onBeforeClose()};
}

test('terminal buffer line lookup finds shifted search result content', () => {
  const ctx = vm.createContext({});
  vm.runInContext(section('function findTerminalBufferLine(', 'function openAllPanesSearchModal('), ctx);
  const bufferOf = (texts) => ({
    length: texts.length,
    getLine(index) {
      return texts[index] === undefined ? null : { translateToString: () => texts[index] };
    },
  });
  assert.equal(ctx.findTerminalBufferLine(bufferOf(['a', 'needle', 'b']), 1, 'needle'), 1);
  assert.equal(ctx.findTerminalBufferLine(bufferOf(['new', 'a', 'needle', 'b']), 1, 'needle'), 2);
  assert.equal(ctx.findTerminalBufferLine(bufferOf(['needle', 'a', 'b']), 2, 'needle'), 0);
  assert.equal(ctx.findTerminalBufferLine(bufferOf(['a', 'b']), 1, 'needle'), -1);
});

test('typing during save retains draft and undo history, and next save uses the new disk hash', async () => {
  const e=editorContext();e.ctx.openFilePreviewModal('file.txt');await new Promise(resolve=>setImmediate(resolve));
  e.elements.get('#file-preview-edit').listeners.click();
  const textarea=e.body.textarea;textarea.value='first';textarea.listeners.input({inputType:'insertText'});
  const first=e.elements.get('#file-preview-save').listeners.click();
  textarea.value='first plus later';textarea.listeners.input({inputType:'insertText'});
  assert.equal(e.guard(),false,'closing while saving is blocked');
  e.elements.get('#file-preview-cancel').listeners.click();assert.equal(e.body.textarea,textarea);
  e.finish();await first;
  assert.equal(e.body.textarea,textarea);assert.equal(textarea.value,'first plus later');
  assert.equal(e.requests[0].content,'first');assert.equal(e.elements.get('#file-preview-save').disabled,false);
  assert.match(e.elements.get('#file-edit-hint').textContent,/已修改/);
  assert.equal(e.elements.get('#file-preview-undo').disabled,false);
  const second=e.elements.get('#file-preview-save').listeners.click();
  assert.equal(e.requests[1].expectedHash,'h2');assert.equal(e.requests[1].content,'first plus later');
  e.finish();await second;assert.equal(e.body.textarea,null);assert.match(e.body.html,/first plus later/);
});
