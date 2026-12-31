import { App, CliCredentialsStackSynthesizer } from 'aws-cdk-lib';
import { AppStack, REGION, STACK_NAME } from '../lib/app-stack.ts';

const account = process.env.CDK_DEFAULT_ACCOUNT;
if (!account) {
  throw new Error('No AWS account found. Run this with AWS credentials.');
}

const app = new App();
new AppStack(app, STACK_NAME, {
  env: { account, region: REGION },
  // The GitHub role calls CloudFormation itself rather than going through the
  // shared `cdk bootstrap` roles, which can reach every stack in the account.
  synthesizer: new CliCredentialsStackSynthesizer({
    fileAssetsBucketName: `${STACK_NAME}-assets-${account}-${REGION}`,
  }),
  binaryPath: process.env.APP_BINARY ?? '../app/target/aarch64-unknown-linux-musl/release/my-test-app',
  version: process.env.APP_VERSION ?? 'dev',
});
