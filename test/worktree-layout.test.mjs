import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {resolveWorktree} from '../lib/worktree-layout.mjs';
import {resolveAgentWorktree} from '../lib/board.mjs';

function fixture(t) {
  const base=realpathSync(tmpdir()),root=mkdtempSync(join(base,'delegator-layout-'));
  t.after(()=>{assert.equal(dirname(root),base);rmSync(root,{recursive:true,force:true,maxRetries:3})});
  const cfg={worktree:'test-code',branch:'dev/code'},m={project:'test',agents:{code:cfg},worktreeRoot:'..'};
  const marker=join(root,'.worktrees','layout.json'),tree=join(root,'.worktrees',cfg.worktree);
  const admin=join(root,'.git','worktrees','distinct-registry-name');
  const check=()=>resolveAgentWorktree('code',cfg,m,root);
  const write=(name,value)=>writeFileSync(name,value+'\n');
  const activate=()=>{
    mkdirSync(tree,{recursive:true});
    mkdirSync(admin,{recursive:true});
    write(join(tree,'.git'),'gitdir: '+admin);
    write(join(admin,'gitdir'),join(tree,'.git'));
    write(join(admin,'HEAD'),'ref: refs/heads/dev/code');
    write(marker,JSON.stringify({format:'thedelegator.local-worktrees.v1',project:'test'}));
  };
  return {root,m,cfg,admin,tree,marker,write,activate,check};
}
test('preserves default and explicit placements, including a checkout without a linked tree',t=>{
  const f=fixture(t);
  assert.equal(f.check(),join(dirname(f.root),f.cfg.worktree));
  assert.equal(resolveWorktree(f.root,f.m,{}),f.root);
  f.m.worktreeRoot='.worktrees';
  assert.equal(f.check(),f.tree);
});
test('a local placement must bind the declared branch to the same Git repository in both directions',t=>{
  const f=fixture(t);
  f.activate();
  assert.equal(f.check(),f.tree);
  f.write(join(f.admin,'HEAD'),'ref: refs/heads/dev/other');
  assert.throws(f.check,/branch mismatch/);
  f.activate();
  f.write(join(f.admin,'gitdir'),join(f.root,'.git'));
  assert.throws(f.check,/registration/);
  f.activate();
  f.write(join(f.tree,'.git'),'gitdir: '+join(f.root,'other','.git','worktrees','foreign'));
  assert.throws(f.check,/Foreign/);
});
test('wrong project, traversal and unknown format fail without falling back to the previous folder',t=>{
  const f=fixture(t);
  f.activate();
  f.write(f.marker,'{"project":"different","format":"thedelegator.local-worktrees.v1"}');
  assert.throws(f.check,/layout/);
  f.write(f.marker,'{"project":"test","format":"unrecognized"}');
  assert.throws(f.check,/layout/);
  f.activate();
  f.cfg.worktree='../test-code';
  assert.throws(f.check,/layout/);
});
