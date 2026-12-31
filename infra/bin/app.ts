import { App } from 'aws-cdk-lib';
import { AppStack, REGION, STACK_NAME } from '../lib/app-stack.ts';
import { AppSynthesizer } from '../lib/synthesizer.ts';

const account = process.env.CDK_DEFAULT_ACCOUNT;
if (!account) {
  throw new Error('No AWS account found. Run this with AWS credentials.');
}

const binaryPath = process.env.APP_BINARY;
if (!binaryPath?.endsWith('.bin')) {
  throw new Error('Set APP_BINARY to the compiled app. Its name must end in .bin, which CDK keeps in the S3 key.');
}

const app = new App();
new AppStack(app, STACK_NAME, {
  env: { account, region: REGION },
  // The GitHub role calls CloudFormation itself rather than going through the
  // shared `cdk bootstrap` roles, which can reach every stack in the account.
  synthesizer: new AppSynthesizer({
    fileAssetsBucketName: `${STACK_NAME}-assets-${account}-${REGION}`,
  }),
  binaryPath,
  version: process.env.APP_VERSION ?? 'dev',
});
