import {hasWaiverReview} from '../src/security/waiver-review.ts';
import {sha256Hex} from '../src/pure/jcs.ts';
import {commitTree,git,internals,scratch} from './fixture.ts';
import {search,done} from './search.ts';

export async function ownership() {
  const {ownersOfWaivers}=await internals('../src/security/waiver-review.ts',['ownersOfWaivers']);
  const tmp=scratch(),root=tmp.root;
  try {
    git(root,['init','-q','-b','main']);
    const policy=(owner:string)=>'/.forge/waivers.json @'+owner+'\n';
    function tree(owner:string) {
      const blob=git(root,['hash-object','-w','--stdin'],policy(owner));
      return git(root,['mktree'],'100644 blob '+blob+'\tCODEOWNERS\n');
    }
    const baseTree=tree('alice'),base=commitTree(root,baseTree,'base');
    const advanced=commitTree(root,tree('carol'),'main advanced',base);
    const cases:{advanced:boolean;edited:boolean;claim:string;owners:string[];expected:string[]}[]=[];
    git(root,['symbolic-ref','HEAD','refs/heads/pr']);
    for(const edited of [false,true]) {
      const pr=commitTree(root,edited?tree('bob'):baseTree,'PR',base);
      git(root,['update-ref','refs/heads/pr',pr]);
      for(const advance of [false,true]) {
        git(root,['update-ref','refs/heads/main',advance?advanced:base]);
        for(const [claim,sha] of Object.entries({base,pr,advanced})) {
          const hash=sha===base?'alice':sha===pr?(edited?'bob':'alice'):'carol';
          const owners:string[]=ownersOfWaivers(root,{approved_commit_sha:pr,base_commit_sha:sha,codeowners_sha256:sha256Hex(policy(hash))},'main');
          cases.push({advanced:advance,edited,claim,owners,expected:claim==='base'?['@alice']:[]});
        }
      }
    }
    const report=search('WaiverBranchOwnership',cases.map((c,i)=>({i,actor:'',phase:'policy'})),s=>{
      if(s.phase==='checked') return [done(s)];
      const c=cases[s.i];
      return ['@alice','@bob','@carol'].map(actor=>({action:JSON.stringify({...c,actor}),to:{...s,actor,phase:'checked'},
        violation:c.owners.includes(actor)!==c.expected.includes(actor)?'BaseBranchOwners':undefined}));
    });
    if(hasWaiverReview(root,{approved_by:'@bob'})) report.violations.UnsignedReview=['unsigned waiver accepted'];
    report.checks=cases.length+1;return report;
  } finally {tmp.close();}
}
