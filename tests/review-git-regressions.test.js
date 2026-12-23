import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { applyFileHunk, getProjectFileDiff, unstageFile } from '../src/git-changes.js';
import { handleGitApiRoute } from '../src/routes-git.js';

const git = (cwd, ...args) => execFileSync('git', args, {cwd, encoding:'utf8', stdio:['ignore','pipe','pipe']});
function repository(t, committed = true) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'agentsplit-review-git-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  git(root,'init','-q');git(root,'config','core.autocrlf','false');
  if(committed){
    fs.writeFileSync(path.join(root,'sample.txt'),Array.from({length:40},(_,i)=>'line '+(i+1)).join('\n')+'\n');
    git(root,'add','.');git(root,'-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','base');
  }
  return root;
}

test('hunk actions reject a changed preview without changing the index', async t => {
  const root=repository(t);const file=path.join(root,'sample.txt');
  const original=fs.readFileSync(file,'utf8');
  const shown=original.replace('line 30','reviewed edit');fs.writeFileSync(file,shown);
  const preview=await getProjectFileDiff(root,'sample.txt');
  fs.writeFileSync(file,shown.replace('line 2\n','unreviewed edit\n'));
  await assert.rejects(applyFileHunk(root,'sample.txt',0,{expectedDiffHash:preview.diffHash}),err=>err.status===409&&err.code==='DIFF_CHANGED');
  assert.equal(git(root,'diff','--cached'),'');
  const fresh=await getProjectFileDiff(root,'sample.txt');
  await applyFileHunk(root,'sample.txt',1,{expectedDiffHash:fresh.diffHash});
  assert.match(git(root,'diff','--cached'),/reviewed edit/);
  assert.doesNotMatch(git(root,'diff','--cached'),/unreviewed edit/);

  const staged=await getProjectFileDiff(root,'sample.txt',{staged:true});
  git(root,'add','sample.txt');const before=git(root,'diff','--cached');
  await assert.rejects(applyFileHunk(root,'sample.txt',0,{reverse:true,expectedDiffHash:staged.diffHash}),err=>err.code==='DIFF_CHANGED');
  assert.equal(git(root,'diff','--cached'),before);
  const current=await getProjectFileDiff(root,'sample.txt',{staged:true});
  await applyFileHunk(root,'sample.txt',0,{reverse:true,expectedDiffHash:current.diffHash});
  assert.doesNotMatch(git(root,'diff','--cached'),/unreviewed edit/);
});

test('hunk route forwards the preview version and rejects old clients without one', async t => {
  const root=repository(t);const file=path.join(root,'sample.txt');
  fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace('line 30','changed'));
  const preview=await getProjectFileDiff(root,'sample.txt');
  let body={path:root,file:'sample.txt',hunkIndex:0};let response;
  const route=()=>handleGitApiRoute({pathname:'/api/git/hunk',method:'POST',url:new URL('http://localhost/api/git/hunk'),env:process.env,defaultCwd:root,
    readJsonBody:async()=>body,sendJson:(_res,status,data)=>{response={status,data};}});
  await route();assert.equal(response.status,409);assert.equal(response.data.code,'DIFF_CHANGED');assert.equal(git(root,'diff','--cached'),'');
  body={...body,expectedDiffHash:preview.diffHash};await route();assert.equal(response.status,200);assert.match(git(root,'diff','--cached'),/changed/);
});

test('unstaging before the first commit preserves worktree content and other staged files', async t => {
  const root=repository(t,false);fs.writeFileSync(path.join(root,'new.txt'),'staged');fs.writeFileSync(path.join(root,'keep.txt'),'keep');
  git(root,'add','.');fs.writeFileSync(path.join(root,'new.txt'),'later draft');
  await unstageFile(root,'new.txt');
  assert.equal(fs.readFileSync(path.join(root,'new.txt'),'utf8'),'later draft');
  assert.equal(git(root,'ls-files').trim(),'keep.txt');
});

test('an existing HEAD restore error does not remove index entries', async t => {
  const root=repository(t);const calls=[];
  await assert.rejects(unstageFile(root,'sample.txt',{run:async(_command,args)=>{
    calls.push(args);
    if(args[0]==='restore')throw Object.assign(new Error('index locked'),{code:128});
    if(args[0]==='rev-parse')return {stdout:'abc'};
    throw new Error('unexpected command');
  }}),err=>err.code==='GIT_FAILED');
  assert.equal(calls.some(args=>args[0]==='rm'),false);
});
