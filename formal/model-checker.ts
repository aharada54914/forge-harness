import {workflow} from './workflow.ts';
import {epoch} from './epoch.ts';
import {hooks,privileges} from './privileges.ts';
import {inputs} from './inputs.ts';
import {observations} from './observations.ts';
import {ownership} from './ownership.ts';
import {canonical} from './canonical.ts';
import type {Certificate} from './search.ts';

export const models=[workflow,epoch,privileges,hooks,inputs,observations,ownership,canonical] as const;

export async function verifyAll():Promise<Certificate[]> {
  const certificates:Certificate[]=[];
  for(const model of models) certificates.push(await model());
  return certificates;
}

if(import.meta.main) {
  const certificates=await verifyAll();
  console.log(JSON.stringify(certificates,null,2));
  process.exitCode=certificates.some(c=>Object.keys(c.violations).length || c.deadlocks || c.pending)?1:0;
}
