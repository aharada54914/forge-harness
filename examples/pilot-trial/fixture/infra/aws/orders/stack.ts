import { Stack, type App } from 'aws-cdk-lib';
import { Queue } from 'aws-cdk-lib/aws-sqs';

export class OrderStack extends Stack {
  constructor(app: App) {
    super(app, 'OrderStack');
    new Queue(this, 'OrderQueue');
  }
}
