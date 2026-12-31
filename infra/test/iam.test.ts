import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { CfnInclude } from 'aws-cdk-lib/cloudformation-include';

/**
 * Checks what iam/setup.yaml allows, using a small stand-in for IAM's rules.
 * It supports only what that file uses, so it catches mistakes in the policies
 * but doesn't prove how AWS will behave.
 */
const ACCOUNT = '111111111111';
const BUCKET = 'arn:aws:s3:::assets';
const SUBNETS = ['subnet-a', 'subnet-b'];
const VALUES: Record<string, unknown> = {
  'AWS::AccountId': ACCOUNT, VpcId: 'vpc-ours', SubnetIds: SUBNETS, HostedZoneId: 'ZONE',
  DomainName: 'hello.vmtrooper.com', GitHubSubject: 'subject', 'AssetBucket.Arn': BUCKET,
};

type Statement = { Effect: string; Action: string | string[]; Resource: string | string[]; Condition?: Conditions };
type Conditions = Record<string, Record<string, unknown>>;
type Request = Record<string, string | string[]>;

function resolve(value: any): any {
  if (Array.isArray(value)) return value.map(resolve);
  if (typeof value !== 'object' || value === null) return value;
  if ('Ref' in value) return VALUES[value.Ref] ?? value.Ref;
  if ('Fn::GetAtt' in value) {
    const name = [value['Fn::GetAtt']].flat().join('.');
    return VALUES[name] ?? `arn:role/${name.split('.')[0]}`;
  }
  if ('Fn::Sub' in value) return value['Fn::Sub'].replace(/\$\{([^}]+)\}/g, (_: string, name: string) => VALUES[name]);
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, resolve(inner)]));
}

const stack = new Stack(new App(), 'Setup');
new CfnInclude(stack, 'Include', { templateFile: join(import.meta.dirname, '../../iam/setup.yaml') });
const template = Template.fromStack(stack).toJSON();
const resources = template.Resources as Record<string, { Type: string; Properties: any }>;

function statements(role: string): Statement[] {
  const properties = resources[role]!.Properties;
  const inline = properties.Policies.map((policy: any) => policy.PolicyDocument);
  const managed = (properties.ManagedPolicyArns ?? []).map((ref: any) => resources[ref.Ref]!.Properties.PolicyDocument);
  return [...inline, ...managed].flatMap((document) => resolve(document).Statement);
}

const list = <T>(value: T | T[]): T[] => (Array.isArray(value) ? value : [value]);
const matches = (pattern: string, value: string) =>
  new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`).test(value);

function conditionHolds(operator: string, key: string, expected: unknown, request: Request): boolean {
  const actual = request[key] === undefined ? [] : list(request[key]);
  const wanted = list(expected).map(String);
  if (operator === 'Null') return String(actual.length === 0) === wanted[0];
  const forAll = operator.startsWith('ForAllValues:');
  const ifExists = operator.endsWith('IfExists');
  const name = operator.replace('ForAllValues:', '').replace('IfExists', '');
  const compare: Record<string, (value: string) => boolean> = {
    StringEquals: (value) => wanted.includes(value),
    StringNotEquals: (value) => !wanted.includes(value),
    StringLike: (value) => wanted.some((pattern) => matches(pattern, value)),
    ArnLike: (value) => wanted.some((pattern) => matches(pattern, value)),
    ArnEquals: (value) => wanted.includes(value),
    Bool: (value) => value === wanted[0],
    NumericEquals: (value) => Number(value) === Number(wanted[0]),
    NumericLessThanEquals: (value) => Number(value) <= Number(wanted[0]),
  };
  assert.ok(compare[name], `Unsupported operator ${operator}`);
  if (actual.length === 0) return forAll || ifExists;
  return actual.every(compare[name]);
}

function allowed(role: string, action: string, resource: string, request: Request = {}): boolean {
  return statements(role).some((statement) =>
    list(statement.Action).includes(action)
    && list(statement.Resource).some((pattern) => matches(pattern, resource))
    && Object.entries(statement.Condition ?? {}).every(([operator, keys]) =>
      Object.entries(keys).every(([key, expected]) => conditionHolds(operator, key, expected, request))));
}

const GITHUB = 'GitHubRole';
const CFN = 'CloudFormationRole';
const ours = { 'aws:ResourceTag/app': 'my-test-app' };
const tagged = { 'aws:RequestTag/app': 'my-test-app' };
const ec2 = (path: string) => `arn:aws:ec2:us-east-1:${ACCOUNT}:${path}`;
const group = (name: string) => `arn:aws:autoscaling:us-east-1:${ACCOUNT}:autoScalingGroup:id:autoScalingGroupName/${name}`;
const targetGroup = (name: string) => `arn:aws:elasticloadbalancing:us-east-1:${ACCOUNT}:targetgroup/${name}/1`;

test('GitHub can delete binaries and nothing else', () => {
  const key = `${BUCKET}/binaries/abc`;
  assert.ok(allowed(GITHUB, 's3:DeleteObject', key));
  for (const other of ['templates/abc.json', 'deployment-metadata/current.json', 'anything', '']) {
    assert.ok(!allowed(GITHUB, 's3:DeleteObject', `${BUCKET}/${other}`), other);
  }
  assert.ok(!allowed(GITHUB, 's3:DeleteBucket', BUCKET));
  assert.ok(!allowed(GITHUB, 's3:PutObject', `${BUCKET}/deployment-metadata/other.json`));
});

test('the instance can only read binaries', () => {
  assert.ok(allowed('InstanceRole', 's3:GetObject', `${BUCKET}/binaries/abc`));
  assert.ok(!allowed('InstanceRole', 's3:GetObject', `${BUCKET}/deployment-metadata/current.json`));
  assert.ok(!allowed('InstanceRole', 's3:PutObject', `${BUCKET}/binaries/abc`));
  assert.ok(!allowed('InstanceRole', 's3:DeleteObject', `${BUCKET}/binaries/abc`));
});

test('GitHub controls the app stack, but not the setup stack', () => {
  const stackArn = (name: string) => `arn:aws:cloudformation:us-east-1:${ACCOUNT}:stack/${name}/id`;
  assert.ok(allowed(GITHUB, 'cloudformation:DeleteStack', stackArn('my-test-app')));
  assert.ok(!allowed(GITHUB, 'cloudformation:DeleteStack', stackArn('my-test-app-setup')));
  assert.ok(!allowed(GITHUB, 'cloudformation:CreateChangeSet', stackArn('other')));
});

test('each role can pass on exactly one role, to one service', () => {
  const pass = (role: string, target: string, service: string) =>
    allowed(role, 'iam:PassRole', `arn:role/${target}`, { 'iam:PassedToService': service });
  assert.ok(pass(GITHUB, CFN, 'cloudformation.amazonaws.com'));
  assert.ok(!pass(GITHUB, 'InstanceRole', 'ec2.amazonaws.com'));
  assert.ok(pass(CFN, 'InstanceRole', 'ec2.amazonaws.com'));
  assert.ok(!pass(CFN, CFN, 'cloudformation.amazonaws.com'));
  assert.ok(!pass(CFN, 'InstanceRole', 'lambda.amazonaws.com'));
});

test('no role can change IAM, apart from AWS\'s own service-linked roles', () => {
  for (const role of [GITHUB, CFN, 'InstanceRole']) {
    const iam = statements(role).flatMap((statement) => list(statement.Action))
      .filter((action) => action.startsWith('iam:') || action.includes('*'));
    assert.deepEqual(iam.filter((action) => !['iam:PassRole', 'iam:CreateServiceLinkedRole'].includes(action)), []);
  }
});

const newGroup: Request = {
  ...tagged,
  'autoscaling:MaxSize': '1',
  'autoscaling:LaunchTemplateVersionSpecified': 'true',
  'autoscaling:VPCZoneIdentifiers': SUBNETS,
  'autoscaling:TargetGroupARNs': [targetGroup('my-test-app')],
};

test('a new group is limited to one instance and this app\'s settings', () => {
  const create = (changes: Request, name = 'my-test-app-Group-1') =>
    allowed(CFN, 'autoscaling:CreateAutoScalingGroup', group(name), { ...newGroup, ...changes });
  assert.ok(create({}));
  assert.ok(!create({ 'autoscaling:MaxSize': '2' }));
  assert.ok(!create({ 'autoscaling:LaunchTemplateVersionSpecified': 'false' }));
  assert.ok(!create({ 'autoscaling:LaunchConfigurationName': 'old' }));
  assert.ok(!create({ 'autoscaling:VPCZoneIdentifiers': ['subnet-a', 'subnet-other'] }));
  assert.ok(!create({ 'autoscaling:VPCZoneIdentifiers': [] }));
  assert.ok(!create({ 'autoscaling:TargetGroupARNs': [targetGroup('other')] }));
  assert.ok(!create({ 'autoscaling:InstanceTypes': ['m9g.large'] }));
  assert.ok(!create({ 'autoscaling:TargetCapacityTypes': ['on-demand'] }));
  assert.ok(!create({ 'autoscaling:LoadBalancerNames': ['classic'] }));
  assert.ok(!create({ 'autoscaling:TrafficSourceIdentifiers': ['classic'] }));
  assert.ok(!create({ 'autoscaling:TrafficSourceIdentifiers': [targetGroup('other')] }));
  assert.ok(!create({ 'aws:RequestTag/app': 'other' }));
  assert.ok(!create({}, 'other-group'));
});

test('an existing group can shrink to zero, but only grow with a numbered template version', () => {
  const update = (request: Request) =>
    allowed(CFN, 'autoscaling:UpdateAutoScalingGroup', group('my-test-app-Group-1'), { ...ours, ...request });
  assert.ok(update({ 'autoscaling:MaxSize': '0' })); // what deleting the stack does
  assert.ok(update({ 'autoscaling:MaxSize': '1', 'autoscaling:LaunchTemplateVersionSpecified': 'true' }));
  assert.ok(!update({ 'autoscaling:MaxSize': '1' }));
  assert.ok(!update({ 'autoscaling:MaxSize': '1', 'autoscaling:LaunchTemplateVersionSpecified': 'false' }));
  assert.ok(!update({ 'autoscaling:MaxSize': '2', 'autoscaling:LaunchTemplateVersionSpecified': 'true' }));
  assert.ok(!update({ 'autoscaling:LaunchTemplateVersionSpecified': 'false' }));
  assert.ok(!allowed(CFN, 'autoscaling:SetDesiredCapacity', group('my-test-app-Group-1'), ours));
});

test('instances must be small, use IMDSv2 and stay in the chosen network', () => {
  const run = (resource: string, request: Request) => allowed(CFN, 'ec2:RunInstances', resource, request);
  const instance = { 'ec2:InstanceType': 't9g.nano', 'ec2:MetadataHttpTokens': 'required' };
  assert.ok(run(ec2('instance/i'), instance));
  assert.ok(!run(ec2('instance/i'), { ...instance, 'ec2:InstanceType': 't9g.micro' }));
  assert.ok(!run(ec2('instance/i'), { ...instance, 'ec2:MetadataHttpTokens': 'optional' }));
  assert.ok(run('arn:aws:ec2:us-east-1::image/ami', { 'ec2:Owner': 'amazon' }));
  assert.ok(!run('arn:aws:ec2:us-east-1::image/ami', { 'ec2:Owner': '222222222222' }));
  assert.ok(run(ec2('subnet/subnet-a'), { 'ec2:SubnetID': 'subnet-a' }));
  assert.ok(!run(ec2('subnet/subnet-x'), { 'ec2:SubnetID': 'subnet-x' }));
  assert.ok(!run(ec2('network-interface/n'), { 'ec2:Vpc': ec2('vpc/vpc-other') }));
  for (const resource of ['security-group/sg', 'launch-template/lt']) {
    assert.ok(run(ec2(resource), ours));
    assert.ok(!run(ec2(resource), {}));
  }
});

test('unrelated resources cannot be changed, or tagged into reach', () => {
  const sg = ec2('security-group/sg');
  for (const action of ['ec2:DeleteSecurityGroup', 'ec2:AuthorizeSecurityGroupIngress']) {
    assert.ok(allowed(CFN, action, sg, ours));
    assert.ok(!allowed(CFN, action, sg, { 'aws:ResourceTag/app': 'other' }));
    assert.ok(!allowed(CFN, action, sg));
  }
  assert.ok(allowed(CFN, 'ec2:CreateTags', sg, { ...tagged, 'ec2:CreateAction': 'CreateSecurityGroup' }));
  assert.ok(!allowed(CFN, 'ec2:CreateTags', sg, tagged));
  assert.ok(!allowed(CFN, 'ec2:CreateSecurityGroup', ec2('vpc/vpc-other')));
  assert.ok(!allowed(CFN, 'autoscaling:DeleteAutoScalingGroup', group('other'), ours));
  assert.ok(!allowed(CFN, 'elasticloadbalancing:ModifyTargetGroup', targetGroup('other')));
});

test('the ownership tag cannot be changed or removed', () => {
  const template = ec2('launch-template/lt');
  assert.ok(allowed(CFN, 'ec2:CreateTags', template, { ...ours, 'aws:TagKeys': ['Name'] }));
  assert.ok(!allowed(CFN, 'ec2:CreateTags', template, { ...ours, 'aws:RequestTag/app': 'other' }));
  for (const [action, resource] of [
    ['ec2:DeleteTags', template],
    ['autoscaling:DeleteTags', group('my-test-app-Group-1')],
    ['elasticloadbalancing:RemoveTags', targetGroup('my-test-app')],
  ] as const) {
    assert.ok(allowed(CFN, action, resource, { ...ours, 'aws:TagKeys': ['Name'] }), action);
    assert.ok(!allowed(CFN, action, resource, { ...ours, 'aws:TagKeys': ['Name', 'app'] }), action);
    assert.ok(!allowed(CFN, action, resource, ours), action); // means "remove every tag"
  }
});

test('only the app\'s own DNS record can change', () => {
  const change = (name: string, type: string, zone = 'ZONE') =>
    allowed(CFN, 'route53:ChangeResourceRecordSets', `arn:aws:route53:::hostedzone/${zone}`, {
      'route53:ChangeResourceRecordSetsNormalizedRecordNames': [name],
      'route53:ChangeResourceRecordSetsRecordTypes': [type],
    });
  assert.ok(change('hello.vmtrooper.com', 'A'));
  assert.ok(!change('www.vmtrooper.com', 'A'));
  assert.ok(!change('hello.vmtrooper.com', 'TXT'));
  assert.ok(!change('hello.vmtrooper.com', 'A', 'OTHER'));
});

test('unscoped permissions are read-only and limited to us-east-1', () => {
  for (const role of [GITHUB, CFN]) {
    for (const statement of statements(role).filter((s) => list(s.Resource).includes('*'))) {
      const actions = list(statement.Action);
      assert.ok(actions.every((action) => /:(Describe|List)[A-Za-z]+$/.test(action)), String(actions));
      // Route 53 is a global service, so a Region condition doesn't apply.
      if (!actions.every((action) => action.startsWith('route53:'))) {
        assert.equal(statement.Condition?.StringEquals?.['aws:RequestedRegion'], 'us-east-1');
      }
    }
  }
});

test('policies fit AWS\'s size limits, with room for six subnets', () => {
  VALUES.SubnetIds = Array.from({ length: 6 }, (_, i) => `subnet-0123456789abcdef${i}`);
  const size = (document: unknown) => JSON.stringify(resolve(document)).length;
  for (const { Type, Properties } of Object.values(resources)) {
    if (Type === 'AWS::IAM::Role') {
      assert.ok(Properties.Policies.reduce((sum: number, p: any) => sum + size(p.PolicyDocument), 0) < 10_240);
    } else if (Type === 'AWS::IAM::ManagedPolicy') {
      assert.ok(size(Properties.PolicyDocument) < 6_144);
    }
  }
  VALUES.SubnetIds = SUBNETS;
});

test('the asset bucket never expires or versions binaries, and stays private', () => {
  const { Properties } = resources.AssetBucket!;
  assert.equal(Properties.LifecycleConfiguration, undefined);
  assert.equal(Properties.VersioningConfiguration, undefined);
  assert.ok(Object.values(Properties.PublicAccessBlockConfiguration).every((value) => value === true));
});

const ownGroup = group('my-test-app-GroupASG3C6DFE3B-old');
const nextGroup = group('my-test-app-GroupASG3C6DFE3B-new');
const tagGroup = (resource: string, request: Request) =>
  allowed(CFN, 'autoscaling:CreateOrUpdateTags', resource, request);

test('a deploy can create and tag a second group while the first one runs', () => {
  for (const resource of [ownGroup, nextGroup]) {
    assert.ok(allowed(CFN, 'autoscaling:CreateAutoScalingGroup', resource, newGroup));
    // AWS doesn't say whether a new group already shows its tags here, so allow both.
    assert.ok(tagGroup(resource, { ...tagged, 'aws:TagKeys': ['app'] }));
    assert.ok(tagGroup(resource, { ...tagged, ...ours, 'aws:TagKeys': ['app'] }));
  }
  assert.ok(allowed(CFN, 'autoscaling:DeleteAutoScalingGroup', ownGroup, ours));
});

test('an owned group can get other tags, but keeps its ownership tag', () => {
  assert.ok(tagGroup(ownGroup, { ...ours, 'aws:RequestTag/Name': 'demo', 'aws:TagKeys': ['Name'] }));
  assert.ok(!tagGroup(ownGroup, { ...ours, 'aws:RequestTag/app': 'other' }));
});

test('a group that belongs to something else cannot be claimed or changed', () => {
  const others = { 'aws:ResourceTag/app': 'other' };
  for (const resource of [ownGroup, group('my-test-app-other')]) {
    assert.ok(!tagGroup(resource, { ...others, ...tagged }));
    assert.ok(!tagGroup(resource, { ...others, 'aws:RequestTag/Name': 'demo' }));
    assert.ok(!allowed(CFN, 'autoscaling:DeleteTags', resource, { ...others, 'aws:TagKeys': ['Name'] }));
    for (const action of ['UpdateAutoScalingGroup', 'DeleteAutoScalingGroup', 'SuspendProcesses']) {
      assert.ok(!allowed(CFN, `autoscaling:${action}`, resource, { ...others, 'autoscaling:MaxSize': '0' }), action);
    }
  }
});

test('a group without an app tag cannot be claimed, unless it has this stack\'s generated name', () => {
  assert.ok(!tagGroup(group('my-test-app-other'), tagged));
  assert.ok(!tagGroup(group('other'), tagged));
  assert.ok(!tagGroup(ownGroup, { 'aws:RequestTag/Name': 'demo' }));
  // Known limit: IAM sees this exactly as it sees a new group. See iam/README.md.
  assert.ok(tagGroup(ownGroup, tagged));
});

test('shrinking a group to zero cannot change its other settings', () => {
  const empty = (request: Request) => allowed(CFN, 'autoscaling:UpdateAutoScalingGroup', ownGroup,
    { ...ours, 'autoscaling:MinSize': '0', 'autoscaling:MaxSize': '0', ...request });
  assert.ok(empty({}));
  assert.ok(empty({ 'autoscaling:LaunchTemplateVersionSpecified': 'true', 'autoscaling:VPCZoneIdentifiers': SUBNETS }));
  assert.ok(!empty({ 'autoscaling:LaunchTemplateVersionSpecified': 'false' }));
  assert.ok(!empty({ 'autoscaling:VPCZoneIdentifiers': ['subnet-other'] }));
  assert.ok(!empty({ 'autoscaling:VPCZoneIdentifiers': ['subnet-a', 'subnet-other'] }));
  assert.ok(!empty({ 'autoscaling:LaunchConfigurationName': 'old' }));
  assert.ok(!empty({ 'autoscaling:InstanceTypes': ['m9g.large'] }));
  assert.ok(!empty({ 'autoscaling:TargetCapacityTypes': ['on-demand'] }));
});

test('no role can attach a load balancer or target group to an existing group', () => {
  for (const role of [GITHUB, CFN]) {
    const actions = statements(role).flatMap((statement) => list(statement.Action));
    assert.deepEqual(actions.filter((action) => /^autoscaling:(Attach|Detach)/.test(action)), []);
  }
});
