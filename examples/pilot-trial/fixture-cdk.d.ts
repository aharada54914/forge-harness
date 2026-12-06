// API surface used by the static CDK source fixture inspected during the pilot.
declare module 'aws-cdk-lib' {
  export class App {}
  export class Stack { constructor(app: App, id: string); }
}
declare module 'aws-cdk-lib/aws-sqs' {
  import type { Stack } from 'aws-cdk-lib';
  export class Queue { constructor(scope: Stack, id: string); }
}
