import assert from 'node:assert/strict';
import { test } from 'node:test';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { AppStack, INSTANCE_TYPE } from '../lib/app-stack.ts';

function synth(version = 'abc123'): Template {
  const stack = new AppStack(new App(), 'my-test-app', {
    env: { account: '111111111111', region: 'us-east-1' },
    binaryPath: import.meta.filename, // any file will do
    version,
  });
  return Template.fromStack(stack);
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
