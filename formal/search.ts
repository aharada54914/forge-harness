import { createHash } from 'node:crypto';

export type Step<S> = {action:string; to:S; violation?:string};
export interface Certificate {
  model:string; states:number; transitions:number; pending:number; checks:number;
  digest:string; violations:Record<string,string[]>; deadlocks:number;
}

// Multi-source BFS. Record discovery parents once. Evaluate every edge even after
// finding a violation so the counts describe the entire reachable finite graph.
export function search<S>(model:string, initial:S[], next:(state:S)=>Step<S>[],
  inspect:(state:S)=>string|undefined = () => undefined) {
  const queue:S[] = [];
  const parents:number[] = [], labels:string[] = [];
  const ids = new Map<string,number>();
  const hash = createHash('sha256');
  const violations:Record<string,string[]> = {};
  let transitions = 0, deadlocks = 0;
  function add(state:S, parent:number, action:string) {
    const key = JSON.stringify(state);
    const found = ids.get(key);
    if (found !== undefined) return found;
    const index = queue.push(state)-1;
    ids.set(key,index); parents.push(parent); labels.push(action);
    hash.update(JSON.stringify(['state',index,state])+'\n');
    return index;
  }
  function fail(rule:string, i:number, action?:string) {
    const path = action === undefined ? [] : [action];
    while (i >= 0) { path.push(labels[i]); i=parents[i]; }
    if (!violations[rule] || path.length < violations[rule].length) violations[rule]=path.reverse();
  }
  for (const state of initial) add(state,-1,'Init '+JSON.stringify(state));
  let visited=0;
  while (visited<queue.length) {
    const i=visited++, state=queue[i];
    const broken=inspect(state);
    if (broken) fail(broken,i);
    const edges=next(state);
    if (!edges.length) { deadlocks++; fail('NoDeadlock',i); }
    for (const edge of edges) {
      const j=add(edge.to,i,edge.action);
      hash.update(JSON.stringify([i,edge.action,j,edge.violation??null])+'\n');
      transitions++;
      if (edge.violation) fail(edge.violation,i,edge.action);
    }
  }
  return {model,states:visited,transitions,pending:queue.length-visited,checks:0,
    digest:hash.digest('hex'),violations,deadlocks} satisfies Certificate;
}
export const done = <S>(s:S):Step<S> => ({action:'Done',to:s});
