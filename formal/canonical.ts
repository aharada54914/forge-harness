import {isDeepStrictEqual} from 'node:util';
import {canonicalizeJcs} from '../src/pure/jcs.ts';
import {done,search} from './search.ts';

type Json=null|boolean|number|string|Json[]|{[key:string]:Json};
export function canonical() {
  const leaves:Json[]=[null,false,true,0,1,-1,0.5,'','0','null','{}','[]','a,b','\u0000','🦋'];
  const classes:Json[]=[...leaves,[],{},...leaves.map(x=>[x])];
  for(const a of leaves) for(const b of leaves) {
    classes.push([a,b],{b,a},{'🦋':[a],'\uE000':{inner:b}});
  }
  classes.push({c:'[]',a:null,b:[]},Object.fromEntries([['__proto__','x'],['constructor','y']]));
  function permutations<T>(items:T[]):T[][] {
    return items.length===0?[[]]:items.flatMap((item,i)=>permutations(items.filter((_,j)=>j!==i)).map(tail=>[item,...tail]));
  }
  const encodings=new Map<string,number>();
  let checks=0;
  const roots=classes.map((_,i)=>({i,order:-1}));
  const report=search('JcsCanonicalBijection',roots,s=>{
    if(s.order>=0) return [done(s)];
    const value=classes[s.i],variants:Json[]=value && typeof value==='object' && !Array.isArray(value)?
      permutations(Object.entries(value)).map(entries=>Object.fromEntries(entries)):[value];
    const baseline=canonicalizeJcs(value);
    return variants.map((item,order)=>{
      const bytes=canonicalizeJcs(item),previous=encodings.get(bytes);
      let violation;
      if(bytes!==baseline) violation='InsertionOrder';
      if(!isDeepStrictEqual(JSON.parse(bytes),value)) violation='StructuralRoundTrip';
      if(previous!==undefined && !isDeepStrictEqual(value,classes[previous])) violation='Injectivity';
      encodings.set(bytes,s.i);checks++;
      return {action:'encode permutation '+order,to:{...s,order},violation};
    });
  });
  // Number equality on the JSON quotient identifies negative and positive zero.
  if(canonicalizeJcs(-0)!==canonicalizeJcs(0)) report.violations.NumberQuotient=['encode -0','encode 0'];
  report.checks=checks+1;return report;
}
