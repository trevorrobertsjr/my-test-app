import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { AppStack, INSTANCE_TYPE } from '../lib/app-stack.ts';
import { AppSynthesizer } from '../lib/synthesizer.ts';

const BINARY = join(import.meta.dirname, 'fixtures/my-test-app.bin');

function stack(app: App, version = 'abc123'): AppStack {
  return new AppStack(app, 'my-test-app', {
    env: { account: '111111111111', region: 'us-east-1' },
    synthesizer: new AppSynthesizer({ fileAssetsBucketName: 'assets' }),
    binaryPath: BINARY,
    version,
  });
}

function synth(version?: string): Template {
  return Template.fromStack(stack(new App(), version));
}

test('runs one spot ARM instance with IMDSv2', () => {
  synth().hasResourceProperties('AWS::EC2::LaunchTemplate', {
    LaunchTemplateData: {
      InstanceType: INSTANCE_TYPE,
      InstanceMarketOptions: { MarketType: 'spot' },
      MetadataOptions: { HttpTokens: 'required' },
    },
  });
});

test('keeps one instance and swaps the whole group on a change', () => {
  synth().hasResource('AWS::AutoScaling::AutoScalingGroup', {
    Properties: { MinSize: '1', MaxSize: '1' },
    CreationPolicy: { ResourceSignal: { Count: 1 } },
    UpdatePolicy: { AutoScalingReplacingUpdate: { WillReplace: true } },
  });
});

test('replaces the instance for a new version and keeps it for the same one', () => {
  const launchTemplate = (version: string) => synth(version).findResources('AWS::EC2::LaunchTemplate');
  assert.deepEqual(launchTemplate('one'), launchTemplate('one'));
  assert.notDeepEqual(launchTemplate('one'), launchTemplate('two'));
});

test('only the load balancer can reach the instance', () => {
  const template = synth();
  const rules = template.findResources('AWS::EC2::SecurityGroupIngress');
  assert.equal(Object.keys(rules).length, 1);
  template.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
    FromPort: 8080,
    ToPort: 8080,
    SourceSecurityGroupId: Match.anyValue(),
  });
});

test('redirects HTTP to HTTPS', () => {
  const template = synth();
  template.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
    Port: 80,
    DefaultActions: [{ Type: 'redirect', RedirectConfig: { Protocol: 'HTTPS', Port: '443', StatusCode: 'HTTP_301' } }],
  });
  template.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', { Port: 443, Protocol: 'HTTPS' });
});

test('creates no IAM resources', () => {
  const types = Object.values(synth().toJSON().Resources as Record<string, { Type: string }>).map((r) => r.Type);
  assert.deepEqual(types.filter((type) => type.startsWith('AWS::IAM::')), []);
});

test('rejects a version that could inject shell', () => {
  assert.throws(() => synth('x; rm -rf /'), /Invalid version/);
});

test('the group\'s generated name matches the one iam/setup.yaml allows to be tagged', () => {
  const [logicalId] = Object.keys(synth().findResources('AWS::AutoScaling::AutoScalingGroup'));
  assert.match(logicalId!, /^GroupASG/);
});

test('the group uses a numbered launch template version', () => {
  synth().hasResourceProperties('AWS::AutoScaling::AutoScalingGroup', {
    LaunchTemplate: { Version: { 'Fn::GetAtt': [Match.stringLikeRegexp('^LaunchTemplate'), 'LatestVersionNumber'] } },
    LaunchConfigurationName: Match.absent(),
    MixedInstancesPolicy: Match.absent(),
  });
});

test('CDK publishes the binary and the template to separate folders', () => {
  const app = new App();
  stack(app);
  const assembly = app.synth();
  const manifest = JSON.parse(readFileSync(join(assembly.directory, 'my-test-app.assets.json'), 'utf8'));
  const keys = Object.values(manifest.files as Record<string, { destinations: Record<string, { objectKey: string }> }>)
    .flatMap((file) => Object.values(file.destinations)).map((destination) => destination.objectKey).sort();
  assert.equal(keys.length, 2);
  assert.match(keys[0]!, /^binaries\/[0-9a-f]{64}\.bin$/);
  assert.match(keys[1]!, /^templates\/[0-9a-f]{64}\.json$/);
  assert.equal(assembly.getStackByName('my-test-app').template.Outputs.BinaryObjectKey.Value, keys[0]);
});

test('the instance checks the binary before running it', () => {
  const sha256 = createHash('sha256').update(readFileSync(BINARY)).digest('hex');
  const template = synth();
  template.hasOutput('BinarySha256', { Value: sha256 });
  const [launchTemplate] = Object.values(template.findResources('AWS::EC2::LaunchTemplate'));
  const userData = JSON.stringify(launchTemplate!.Properties.LaunchTemplateData.UserData);
  const position = (text: string) => {
    assert.ok(userData.includes(text), text);
    return userData.indexOf(text);
  };
  assert.ok(position('set -euo pipefail') < position('aws s3 cp'));
  assert.ok(position('aws s3 cp') < position(`${sha256}  /usr/local/bin/my-test-app' | sha256sum --check`));
  assert.ok(position('sha256sum --check') < position('systemctl enable'));
});
