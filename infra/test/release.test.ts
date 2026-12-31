import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { beforeEach, test } from 'node:test';
import { cleanup, keyFromTemplate, record, RECORD_KEY, verify, type Context } from '../lib/release.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
/** CDK's key differs from the file's SHA-256, so the fake does the same. */
const keyOf = (content: string) => `binaries/${hash(`cdk:${content}`)}.bin`;
const A = keyOf('app A');
const B = keyOf('app B');
const C = keyOf('app C');

/** An in-memory AWS account, driven through the same CLI arguments. */
class FakeAws implements Context {
  bucket = 'assets';
  objects = new Map<string, string>();
  stack: { status: string; key: string; sha256: string } | undefined;
  groups: { name: string; key: string; state: string; ids: (string | undefined)[] }[] = [];
  targets: { id: string | undefined; state: string }[] = [];
  /** Runs on each retry, to change the account while `verify` waits. */
  onSleep = () => {};
  fail = new Set<string>();
  logs: string[] = [];
  sleeps = 0;

  log = (message: string) => void this.logs.push(message);
  sleep = async () => {
    this.sleeps++;
    this.onSleep();
  };
  private launched = 0;

  aws = (args: string[]): string => {
    const command = args[1]!;
    const option = (name: string) => args[args.indexOf(name) + 1]!;
    if (this.fail.has(command)) throw new Error(`An error occurred (AccessDenied) calling ${command}`);
    switch (command) {
      case 'get-object': {
        const body = this.objects.get(option('--key'));
        if (body === undefined) throw new Error('An error occurred (NoSuchKey) when calling GetObject');
        writeFileSync(args.at(-1)!, body);
        return '{}';
      }
      case 'put-object':
        this.objects.set(option('--key'), readFileSync(option('--body'), 'utf8'));
        return '{}';
      case 'delete-object':
        this.objects.delete(option('--key'));
        return '';
      case 'list-objects-v2': {
        const keys = [...this.objects.keys()].filter((key) => key.startsWith(option('--prefix')));
        return JSON.stringify(keys.length > 0 ? { Contents: keys.map((Key) => ({ Key })) } : {});
      }
      case 'describe-stacks':
        if (!this.stack) throw new Error('Stack with id my-test-app does not exist');
        return JSON.stringify({ Stacks: [{
          StackStatus: this.stack.status,
          Outputs: [
            { OutputKey: 'BinaryObjectKey', OutputValue: this.stack.key },
            { OutputKey: 'BinarySha256', OutputValue: this.stack.sha256 },
          ],
        }] });
      case 'describe-stack-resources':
        return JSON.stringify({ StackResources: [
          { ResourceType: 'AWS::AutoScaling::AutoScalingGroup', PhysicalResourceId: this.groups.at(-1)?.name },
          { ResourceType: 'AWS::ElasticLoadBalancingV2::TargetGroup', PhysicalResourceId: 'target-group' },
        ] });
      case 'describe-auto-scaling-groups':
        return JSON.stringify({ AutoScalingGroups: this.groups.map((group) => {
          const LaunchTemplate = { LaunchTemplateId: group.key, Version: '7' };
          return {
            AutoScalingGroupName: group.name,
            LaunchTemplate,
            Instances: group.ids.map((InstanceId) =>
              ({ InstanceId, LifecycleState: group.state, HealthStatus: 'Healthy', LaunchTemplate })),
          };
        }) });
      case 'describe-target-health':
        return JSON.stringify({ TargetHealthDescriptions: this.targets.map(({ id, state }) => ({
          Target: { Id: id, Port: 8080 },
          HealthCheckPort: '8080',
          TargetHealth: { State: state },
        })) });
      case 'describe-launch-template-versions': {
        const userData = `aws s3 cp s3://assets/${option('--launch-template-id')} /usr/local/bin/my-test-app`;
        return JSON.stringify({ LaunchTemplateVersions: [
          { LaunchTemplateData: { UserData: Buffer.from(userData).toString('base64') } },
        ] });
      }
      default:
        throw new Error(`Unexpected command: ${args.join(' ')}`);
    }
  };

  get record() {
    return JSON.parse(this.objects.get(RECORD_KEY)!);
  }

  get binaries() {
    return [...this.objects.keys()].filter((key) => key.startsWith('binaries/')).sort();
  }

  /** What `cdk deploy` does: upload the binary, then replace the group. */
  cdkDeploy(content: string) {
    const key = keyOf(content);
    this.objects.set(key, content);
    this.objects.set(`templates/${hash(content)}.json`, '{}');
    this.stack = { status: 'UPDATE_COMPLETE', key, sha256: hash(content) };
    this.groups = [{ name: `my-test-app-${key.slice(9, 15)}`, key, state: 'InService', ids: [] }];
    this.launchInstance();
  }

  /** Starts an instance, as a deploy or a Spot replacement does. */
  launchInstance(state = 'healthy'): string {
    const id = `i-${String(++this.launched).padStart(17, '0')}`;
    this.groups.at(-1)!.ids = [id];
    this.targets = [{ id, state }];
    return id;
  }

  destroy() {
    this.stack = undefined;
    this.groups = [];
    this.targets = [];
  }
}

let aws: FakeAws;
beforeEach(() => { aws = new FakeAws(); });

/** The whole deploy job. */
async function deploy(content: string, commit = 'commit') {
  record(aws, keyOf(content));
  aws.cdkDeploy(content);
  await verify(aws, hash(content));
  cleanup(aws, commit);
}

test('first deploy into an empty bucket keeps the binary', async () => {
  await deploy('app A', 'c1');
  assert.deepEqual(aws.binaries, [A]);
  assert.equal(aws.record.current.key, A);
  assert.equal(aws.record.current.sha256, hash('app A'));
  assert.equal(aws.record.current.commit, 'c1');
  assert.deepEqual(aws.record.pendingCleanup, []);
});

test('a changed binary replaces the old one, and nothing else is deleted', async () => {
  await deploy('app A');
  aws.objects.set('unrelated.txt', 'keep');
  await deploy('app B');
  assert.deepEqual(aws.binaries, [B]);
  assert.ok(aws.objects.has('unrelated.txt'));
  assert.ok(aws.objects.has(RECORD_KEY));
  assert.equal([...aws.objects.keys()].filter((key) => key.startsWith('templates/')).length, 2);
});

test('redeploying an identical binary keeps it', async () => {
  await deploy('app A', 'c1');
  await deploy('app A', 'c2');
  assert.deepEqual(aws.binaries, [A]);
  assert.equal(aws.record.current.commit, 'c2');
});

test('the record survives teardown, and the next deploy cleans up', async () => {
  await deploy('app A');
  aws.destroy();
  assert.deepEqual(aws.binaries, [A]);
  await deploy('app B');
  assert.deepEqual(aws.binaries, [B]);
});

test('a failed upload or rollback keeps the old binary, and later cleans up the new one', async () => {
  await deploy('app A');
  record(aws, B);
  aws.objects.set(B, 'app B'); // uploaded, then CloudFormation rolled back
  aws.stack!.status = 'UPDATE_ROLLBACK_COMPLETE';
  await assert.rejects(verify(aws, hash('app B')), /UPDATE_ROLLBACK_COMPLETE/);
  assert.throws(() => cleanup(aws, 'c'), /UPDATE_ROLLBACK_COMPLETE/);
  assert.deepEqual(aws.binaries, [A, B].sort());
  assert.equal(aws.record.current.key, A);

  await deploy('app C');
  assert.deepEqual(aws.binaries, [C]);
});

test('an S3 checksum mismatch fails verification and deletes nothing', async () => {
  await deploy('app A');
  record(aws, B);
  aws.cdkDeploy('app B');
  aws.objects.set(B, 'tampered');
  await assert.rejects(verify(aws, hash('app B')), /Checksum mismatch/);
  assert.ok(aws.binaries.includes(A));
});

test('an instance or target that stays unhealthy fails verification', async () => {
  await deploy('app A');
  record(aws, B);
  aws.cdkDeploy('app B');
  aws.targets[0]!.state = 'unhealthy';
  await assert.rejects(verify(aws, hash('app B')), /did not become healthy/);
  aws.targets[0]!.state = 'healthy';
  aws.groups[0]!.state = 'Pending';
  await assert.rejects(verify(aws, hash('app B')), /did not become healthy/);
  assert.ok(aws.binaries.includes(A));
});

test('a deploy that fails the live check leaves both binaries, whichever is redeployed', async () => {
  await deploy('app A');
  record(aws, B);
  aws.cdkDeploy('app B');
  await verify(aws, hash('app B')); // then the live check fails, so no cleanup
  assert.deepEqual(aws.binaries, [A, B].sort());
  assert.equal(aws.record.current.key, A);
  await deploy('app A');
  assert.deepEqual(aws.binaries, [A]);
});

test('cleanup refuses to run while the previous group still exists', async () => {
  await deploy('app A');
  const [oldGroup] = aws.groups;
  record(aws, B);
  aws.cdkDeploy('app B');
  aws.groups.unshift(oldGroup!);
  assert.throws(() => cleanup(aws, 'c'), /Expected only the group/);
  assert.ok(aws.binaries.includes(A));
});

test('cleanup refuses to run if the group uses a different binary from the stack', async () => {
  await deploy('app A');
  record(aws, B);
  aws.cdkDeploy('app B');
  aws.groups[0]!.key = A;
  assert.throws(() => cleanup(aws, 'c'), /does not use/);
  assert.deepEqual(aws.binaries, [A, B].sort());
});

test('a failed deletion is reported and retried by the next deploy', async () => {
  await deploy('app A');
  aws.fail.add('delete-object');
  await assert.rejects(deploy('app B'), /live, but cleanup did not finish/);
  assert.equal(aws.record.current.key, B);
  assert.deepEqual(aws.record.pendingCleanup, [A]);
  aws.fail.clear();
  await deploy('app B'); // same binary again: only the leftover goes
  assert.deepEqual(aws.binaries, [B]);
  assert.deepEqual(aws.record.pendingCleanup, []);
});

test('cleanup that stopped after deleting, before saving, can run again', async () => {
  await deploy('app A');
  record(aws, B);
  aws.cdkDeploy('app B');
  cleanup(aws, 'c');
  aws.objects.set(RECORD_KEY, JSON.stringify({ ...aws.record, pendingCleanup: [A] }));
  cleanup(aws, 'c');
  assert.deepEqual(aws.binaries, [B]);
  assert.deepEqual(aws.record.pendingCleanup, []);
});

for (const [name, text] of Object.entries({
  'not JSON': '{oops',
  'wrong shape': '{"current":null}',
  'a key outside binaries/': JSON.stringify({ current: null, pendingCleanup: ['templates/x.json'] }),
  'a path trick': JSON.stringify({ current: null, pendingCleanup: [`${A}/../../templates/x`] }),
})) {
  test(`a malformed record (${name}) deletes nothing and reports the old binary`, async () => {
    await deploy('app A');
    aws.objects.set(RECORD_KEY, text);
    await deploy('app B');
    assert.deepEqual(aws.binaries, [A, B].sort());
    assert.ok(aws.logs.some((line) => line.includes('malformed')));
    assert.ok(aws.logs.some((line) => line.startsWith('::warning::Kept') && line.includes(A)));
  });
}

test('denied access to the record stops the deploy instead of starting a new record', async () => {
  await deploy('app A');
  aws.fail.add('get-object');
  assert.throws(() => record(aws, B), /AccessDenied/);
  assert.equal(aws.record.current.key, A);
});

test('a record that goes missing before cleanup deletes nothing', async () => {
  await deploy('app A');
  record(aws, B);
  aws.cdkDeploy('app B');
  aws.objects.delete(RECORD_KEY);
  assert.throws(() => cleanup(aws, 'c'), /is missing/);
  assert.ok(aws.binaries.includes(A));
});

test('only a well-formed key is accepted from the template', () => {
  const template = (Value: unknown) => JSON.stringify({ Outputs: { BinaryObjectKey: { Value } } });
  assert.equal(keyFromTemplate(template(A)), A);
  for (const bad of ['templates/x', '', { Ref: 'X' }, `x${A}`]) {
    assert.throws(() => keyFromTemplate(template(bad)));
  }
});

const STALE = 'i-0aaaaaaaaaaaaaaaa';

/** App A is live and recorded. App B has been deployed, but not verified. */
async function deployedB() {
  await deploy('app A');
  record(aws, B);
  aws.cdkDeploy('app B');
  aws.sleeps = 0;
  return aws.targets[0]!;
}

async function assertNotVerified(message: RegExp) {
  await assert.rejects(verify(aws, hash('app B')), message);
  assert.throws(() => cleanup(aws, 'c'), message);
  assert.deepEqual(aws.binaries, [A, B].sort());
  assert.equal(aws.record.current.key, A);
}

test('the current instance passes when it is the healthy target', async () => {
  await deployedB();
  await verify(aws, hash('app B'));
  assert.equal(aws.sleeps, 0);
});

test('an unrelated healthy target cannot stand in for the current instance', async () => {
  await deployedB();
  aws.targets = [{ id: STALE, state: 'healthy' }];
  await assertNotVerified(/has no target for i-/);
});

test('a healthy stale target cannot hide an unhealthy current one', async () => {
  const current = await deployedB();
  current.state = 'unhealthy';
  aws.targets.push({ id: STALE, state: 'healthy' });
  await assertNotVerified(new RegExp(`reports ${current.id} as unhealthy`));
  assert.equal(aws.sleeps, 29); // the full wait, then failure
});

test('an old target that is draining does not matter', async () => {
  await deployedB();
  aws.targets.push({ id: STALE, state: 'draining' });
  await verify(aws, hash('app B'));
});

test('extra healthy targets are reported as ambiguous', async () => {
  await deployedB();
  aws.targets.push({ id: STALE, state: 'healthy' }, { id: 'i-0bbbbbbbbbbbbbbbb', state: 'healthy' });
  await assertNotVerified(/Other targets are also healthy: i-0a+, i-0b+/);
});

for (const id of [undefined, '', 'i-', '10.0.0.1']) {
  test(`an invalid ID (${JSON.stringify(id)}) fails at once and deletes nothing`, async () => {
    await deployedB();
    const [instance] = aws.groups[0]!.ids;
    aws.groups[0]!.ids = [id];
    await assertNotVerified(/Auto Scaling returned a missing or invalid instance ID/);
    aws.groups[0]!.ids = [instance];
    aws.targets = [{ id, state: 'healthy' }];
    await assertNotVerified(/The load balancer returned a missing or invalid instance ID/);
    assert.equal(aws.sleeps, 0);
  });
}

test('a group with no instance, or two, is not verified', async () => {
  const current = await deployedB();
  aws.groups[0]!.ids = [];
  await assertNotVerified(/found 0: none/);
  aws.groups[0]!.ids = [current.id, STALE];
  await assertNotVerified(/found 2/);
});

test('a target that becomes healthy while waiting is accepted', async () => {
  const current = await deployedB();
  current.state = 'initial';
  aws.onSleep = () => { if (aws.sleeps === 3) current.state = 'healthy'; };
  await verify(aws, hash('app B'));
  assert.equal(aws.sleeps, 3);
});

test('a Spot replacement during verification is followed to the new instance', async () => {
  const old = await deployedB();
  old.state = 'draining';
  aws.onSleep = () => {
    if (aws.sleeps === 1) {
      aws.launchInstance('initial');
      aws.targets.push(old);
    }
    if (aws.sleeps === 2) aws.targets[0]!.state = 'healthy';
  };
  await verify(aws, hash('app B'));
  assert.equal(aws.sleeps, 2);
  assert.notEqual(aws.groups[0]!.ids[0], old.id);
});

test('a Spot replacement after verification stops cleanup until it is healthy', async () => {
  await deployedB();
  await verify(aws, hash('app B'));
  aws.launchInstance('initial');
  assert.throws(() => cleanup(aws, 'c'), /changed after it was verified. Nothing was deleted/);
  assert.deepEqual(aws.binaries, [A, B].sort());
  assert.equal(aws.record.current.key, A);

  aws.targets[0]!.state = 'healthy';
  cleanup(aws, 'c');
  assert.deepEqual(aws.binaries, [B]);
});
