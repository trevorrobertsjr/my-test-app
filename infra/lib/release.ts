import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STACK_NAME } from './app-stack.ts';

/**
 * Tracks uploaded binaries, and deletes the ones a successful deploy replaced.
 *
 *   record   before the deploy: note the binary that is about to be uploaded
 *   verify   after the deploy: check the uploaded file and the instance
 *   cleanup  after the live site check: delete superseded binaries
 *
 * The record lives in S3, so it survives the nightly teardown. Every error
 * stops the run before anything is deleted.
 */
export const RECORD_KEY = 'deployment-metadata/current.json';
const INSTANCE_ID = /^i-[0-9a-f]{8,17}$/;
const BINARY_KEY = /^binaries\/[0-9a-f]{64}\.bin$/;
const HEALTH_ATTEMPTS = 30;
const HEALTH_DELAY_MS = 10_000;

export interface DeploymentRecord {
  /** The last binary that was deployed and passed every check. */
  current: { key: string; sha256: string; commit: string; deployedAt: string } | null;
  /** Other uploaded binaries. Deleted after the next successful deploy. */
  pendingCleanup: string[];
}

export interface Context {
  /** Runs the AWS CLI and returns its output. Throws if the command fails. */
  aws(args: string[]): string;
  bucket: string;
  log(message: string): void;
  sleep(ms: number): Promise<void>;
}

export function parseRecord(text: string): DeploymentRecord {
  const { current, pendingCleanup } = JSON.parse(text) as DeploymentRecord;
  const currentIsValid = current === null || (
    BINARY_KEY.test(current.key) &&
    /^[0-9a-f]{64}$/.test(current.sha256) &&
    typeof current.commit === 'string' &&
    typeof current.deployedAt === 'string'
  );
  if (!currentIsValid || !Array.isArray(pendingCleanup) || !pendingCleanup.every((key) => BINARY_KEY.test(key))) {
    throw new Error('unexpected contents');
  }
  return { current, pendingCleanup };
}

function json<T>(context: Context, args: string[]): T {
  return JSON.parse(context.aws([...args, '--output', 'json']));
}

function download(context: Context, key: string): Buffer {
  const directory = mkdtempSync(join(tmpdir(), 'release-'));
  try {
    const file = join(directory, 'object');
    context.aws(['s3api', 'get-object', '--bucket', context.bucket, '--key', key, file]);
    return readFileSync(file);
  } finally {
    rmSync(directory, { recursive: true });
  }
}

/** Returns the raw record, or undefined if there isn't one yet. */
function readRecord(context: Context): string | undefined {
  try {
    return download(context, RECORD_KEY).toString('utf8');
  } catch (error) {
    // Any other failure, such as denied access, must not look like "no record".
    if (String(error).includes('NoSuchKey')) return undefined;
    throw error;
  }
}

function writeRecord(context: Context, record: DeploymentRecord): void {
  const directory = mkdtempSync(join(tmpdir(), 'release-'));
  try {
    const file = join(directory, 'record.json');
    writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
    context.aws(['s3api', 'put-object', '--bucket', context.bucket, '--key', RECORD_KEY,
      '--body', file, '--content-type', 'application/json']);
  } finally {
    rmSync(directory, { recursive: true });
  }
}

/** The binary key in a synthesized template, before it is deployed. */
export function keyFromTemplate(template: string): string {
  const key = JSON.parse(template).Outputs?.BinaryObjectKey?.Value;
  if (typeof key !== 'string' || !BINARY_KEY.test(key)) {
    throw new Error('The synthesized template has no valid BinaryObjectKey output.');
  }
  return key;
}

export function record(context: Context, newKey: string): void {
  const text = readRecord(context);
  let saved: DeploymentRecord = { current: null, pendingCleanup: [] };
  if (text === undefined) {
    context.log('No deployment record yet. Starting one.');
  } else {
    try {
      saved = parseRecord(text);
    } catch (error) {
      context.log(`::warning::${RECORD_KEY} is malformed (${(error as Error).message}). `
        + 'Starting a new record. Binaries from the old one are kept, and listed after the deploy.');
    }
  }
  if (saved.current?.key !== newKey && !saved.pendingCleanup.includes(newKey)) {
    saved.pendingCleanup.push(newKey);
  }
  writeRecord(context, saved);
}

interface Stack {
  StackStatus: string;
  Outputs?: { OutputKey: string; OutputValue: string }[];
}

/** The deployed binary, only if the last CloudFormation deploy fully succeeded. */
function deployedBinary(context: Context): { key: string; sha256: string } {
  const { Stacks: [stack] } = json<{ Stacks: Stack[] }>(context,
    ['cloudformation', 'describe-stacks', '--stack-name', STACK_NAME]);
  if (!stack) throw new Error(`The stack ${STACK_NAME} was not found.`);
  if (!['CREATE_COMPLETE', 'UPDATE_COMPLETE'].includes(stack.StackStatus)) {
    throw new Error(`The stack is ${stack.StackStatus}, so this deploy did not succeed.`);
  }
  const output = (name: string): string =>
    stack.Outputs?.find((o) => o.OutputKey === name)?.OutputValue ?? '';
  const key = output('BinaryObjectKey');
  if (!BINARY_KEY.test(key)) throw new Error(`The stack has an invalid binary key: "${key}"`);
  return { key, sha256: output('BinarySha256') };
}

interface Instance {
  InstanceId?: string;
  LifecycleState: string;
  HealthStatus: string;
  LaunchTemplate?: LaunchTemplate;
}
interface Group {
  AutoScalingGroupName: string;
  LaunchTemplate?: LaunchTemplate;
  Instances: Instance[];
}
interface TargetHealthDescription {
  Target?: { Id?: string };
  TargetHealth?: { State?: string; Reason?: string };
}
interface LaunchTemplate { LaunchTemplateId: string; Version: string }

/** The stack's own group. Fails if an older group of this app still exists. */
function onlyGroup(context: Context, expectedName: string): Group {
  const { AutoScalingGroups: groups } = json<{ AutoScalingGroups: Group[] }>(context, ['autoscaling',
    'describe-auto-scaling-groups', '--filters', `Name=tag:app,Values=${STACK_NAME}`]);
  const names = groups.map((group) => group.AutoScalingGroupName);
  if (names.length !== 1 || names[0] !== expectedName) {
    throw new Error(`Expected only the group ${expectedName}, but found: ${names.join(', ') || 'none'}`);
  }
  return groups[0]!;
}

function stackResource(context: Context, type: string): string {
  const resources = json<{ StackResources: { ResourceType: string; PhysicalResourceId?: string }[] }>(context,
    ['cloudformation', 'describe-stack-resources', '--stack-name', STACK_NAME])
    .StackResources.filter((resource) => resource.ResourceType === type);
  const id = resources[0]?.PhysicalResourceId;
  if (resources.length !== 1 || !id) throw new Error(`Expected one ${type} in the stack, found ${resources.length}.`);
  return id;
}

export async function verify(context: Context, expectedSha256: string): Promise<void> {
  const deployed = deployedBinary(context);
  const actual = createHash('sha256').update(download(context, deployed.key)).digest('hex');
  if (actual !== expectedSha256 || deployed.sha256 !== expectedSha256) {
    throw new Error(`Checksum mismatch. Built ${expectedSha256}, in S3 ${actual}, in the stack ${deployed.sha256}.`);
  }
  context.log(`${deployed.key} matches the binary from the build job.`);

  for (let attempt = 1; ; attempt++) {
    // Look everything up again each time, in case Spot replaces the instance.
    const problem = healthProblem(context, currentGroup(context));
    if (!problem) {
      context.log('The instance is healthy, and the load balancer is sending traffic to it.');
      return;
    }
    if (attempt === HEALTH_ATTEMPTS) throw new Error(`The deploy did not become healthy in time. ${problem}`);
    context.log(`Waiting: ${problem}`);
    await context.sleep(HEALTH_DELAY_MS);
  }
}

function currentGroup(context: Context): Group {
  return onlyGroup(context, stackResource(context, 'AWS::AutoScaling::AutoScalingGroup'));
}

/**
 * Says why the group's one instance isn't serving traffic, or returns undefined
 * if it is. The healthy target must be that exact instance, because a leftover
 * target from an earlier deploy can be healthy too.
 */
function healthProblem(context: Context, group: Group): string | undefined {
  const targetGroup = stackResource(context, 'AWS::ElasticLoadBalancingV2::TargetGroup');
  const targets = json<{ TargetHealthDescriptions: TargetHealthDescription[] }>(context,
    ['elbv2', 'describe-target-health', '--target-group-arn', targetGroup])
    .TargetHealthDescriptions.map(({ Target, TargetHealth }) => ({
      id: validInstanceId(Target?.Id, 'The load balancer'),
      state: TargetHealth?.State ?? 'unknown',
      reason: TargetHealth?.Reason,
    }));
  const ids = group.Instances.map((instance) => validInstanceId(instance.InstanceId, 'Auto Scaling'));

  const [instance] = group.Instances;
  const [id] = ids;
  if (!instance || ids.length !== 1) {
    return `Expected one instance in the group, found ${ids.length}: ${ids.join(', ') || 'none'}.`;
  }
  if (instance.LifecycleState !== 'InService' || instance.HealthStatus !== 'Healthy') {
    return `Auto Scaling reports ${id} as ${instance.LifecycleState} and ${instance.HealthStatus}.`;
  }
  const own = targets.filter((target) => target.id === id);
  if (own.length === 0) return `The load balancer has no target for ${id}.`;
  const notHealthy = own.find((target) => target.state !== 'healthy');
  if (notHealthy) {
    return `The load balancer reports ${id} as ${notHealthy.state} (${notHealthy.reason ?? 'no reason given'}).`;
  }
  // Old targets may be draining or unhealthy, but must not take traffic.
  const others = targets.filter((target) => target.id !== id && target.state === 'healthy');
  if (others.length > 0) {
    return `Other targets are also healthy: ${others.map((target) => target.id).join(', ')}.`;
  }
  return undefined;
}

function validInstanceId(id: string | undefined, source: string): string {
  if (!id || !INSTANCE_ID.test(id)) {
    throw new Error(`${source} returned a missing or invalid instance ID: "${id ?? ''}"`);
  }
  return id;
}

/** Every binary that a current or replacement instance would download. */
function binariesInUse(context: Context, group: Group): Set<string> {
  const templates = [group.LaunchTemplate, ...group.Instances.map((instance) => instance.LaunchTemplate)];
  const inUse = new Set<string>();
  for (const template of templates) {
    if (!template) throw new Error('The group or an instance has no launch template.');
    const { LaunchTemplateVersions: [version] } = json<{
      LaunchTemplateVersions: { LaunchTemplateData: { UserData?: string } }[];
    }>(context, ['ec2', 'describe-launch-template-versions',
      '--launch-template-id', template.LaunchTemplateId, '--versions', template.Version]);
    const userData = Buffer.from(version?.LaunchTemplateData.UserData ?? '', 'base64').toString('utf8');
    for (const [key] of userData.matchAll(/binaries\/[0-9a-f]{64}\.bin/g)) inUse.add(key);
  }
  return inUse;
}

export function cleanup(context: Context, commit: string, now = new Date()): void {
  const deployed = deployedBinary(context);
  const group = currentGroup(context);
  // Check again, in case Spot replaced the instance after `verify`.
  const problem = healthProblem(context, group);
  if (problem) {
    throw new Error(`The deployment changed after it was verified. Nothing was deleted, and the next deploy `
      + `retries the cleanup. ${problem}`);
  }
  const inUse = binariesInUse(context, group);
  if (!inUse.has(deployed.key)) {
    throw new Error(`The running group does not use ${deployed.key}. Nothing was deleted.`);
  }

  const text = readRecord(context);
  if (text === undefined) throw new Error(`${RECORD_KEY} is missing. Nothing was deleted.`);
  const saved = parseRecord(text);
  const superseded = new Set(saved.pendingCleanup);
  if (saved.current) superseded.add(saved.current.key);
  superseded.delete(deployed.key);

  // Save the plan first. If a deletion fails, the next deploy retries it.
  const updated: DeploymentRecord = {
    current: { ...deployed, commit, deployedAt: now.toISOString() },
    pendingCleanup: [...superseded],
  };
  writeRecord(context, updated);

  const failures: string[] = [];
  for (const key of superseded) {
    if (inUse.has(key)) {
      failures.push(`${key} is still in use`);
      continue;
    }
    try {
      context.aws(['s3api', 'delete-object', '--bucket', context.bucket, '--key', key]);
      updated.pendingCleanup = updated.pendingCleanup.filter((pending) => pending !== key);
      context.log(`Deleted superseded ${key}.`);
    } catch (error) {
      failures.push(`${key}: ${(error as Error).message}`);
    }
  }
  if (superseded.size > 0) writeRecord(context, updated);

  const known = new Set([deployed.key, ...updated.pendingCleanup]);
  const { Contents: stored = [] } = json<{ Contents?: { Key: string }[] }>(context, ['s3api', 'list-objects-v2',
    '--bucket', context.bucket, '--prefix', 'binaries/']);
  const unknown = stored.map((object) => object.Key).filter((key) => !known.has(key));
  if (unknown.length > 0) {
    context.log(`::warning::Kept binaries that no deployment record mentions: ${unknown.join(', ')}`);
  }
  if (failures.length > 0) {
    throw new Error(`The deploy succeeded and is live, but cleanup did not finish. `
      + `The next deploy retries it. ${failures.join('; ')}`);
  }
}
