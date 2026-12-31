import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const read = (name: string) => readFileSync(join(import.meta.dirname, '../../.github/workflows', name), 'utf8');
const deploy = read('deploy.yml');
const destroy = read('destroy.yml');
const [header = '', jobs = ''] = deploy.split('\njobs:\n');
const [buildJob = '', deployJob = ''] = jobs.split('\n  deploy:\n');

test('the build job cannot reach AWS', () => {
  assert.match(header, /^permissions: \{\}$/m);
  assert.match(buildJob, /permissions:\n      contents: read\n    \w/);
  assert.doesNotMatch(buildJob, /id-token: write|secrets\.|configure-aws-credentials/);
});

test('the deploy job uses the build job\'s binary and never compiles', () => {
  assert.match(deployJob, /needs: build/);
  assert.match(deployJob, /download-artifact@/);
  assert.match(deployJob, /sha256sum --check/);
  assert.match(deployJob, /APP_BINARY: .*binary\/my-test-app\.bin/);
  assert.doesNotMatch(deployJob, /cargo|rustup/);
});

test('steps run in the safe order, and CDK does the only upload', () => {
  const steps = ['sha256sum --check', 'npm ci --ignore-scripts', 'configure-aws-credentials@', 'release.ts record',
    'cdk deploy', 'release.ts verify', 'https://hello.vmtrooper.com', 'release.ts cleanup'];
  const positions = steps.map((step) => deployJob.indexOf(step));
  assert.ok(positions.every((position) => position >= 0), String(positions));
  assert.deepEqual(positions, positions.toSorted((a, b) => a - b));
  assert.doesNotMatch(deployJob, /aws s3 |if: *always|continue-on-error|\|\| true/);
});

test('deploy and destroy share one queue that never drops a waiting run', () => {
  for (const workflow of [deploy, destroy]) {
    assert.match(workflow, /concurrency:\n  group: my-test-app-environment\n  cancel-in-progress: false\n  queue: max\n/);
    assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  }
});

test('teardown runs at midnight in New York and only names the app stack', () => {
  assert.match(destroy, /- cron: "0 0 \* \* \*"\n      timezone: America\/New_York/);
  assert.match(destroy, /workflow_dispatch:/);
  assert.doesNotMatch(destroy, /vars\.DEPLOY_ON_MERGE|\|\| true|continue-on-error|aws s3/);
  assert.deepEqual([...destroy.matchAll(/--stack-name (\S+)/g)].map((match) => match[1]), ['my-test-app', 'my-test-app']);
});

test('every action is pinned to a full commit', () => {
  for (const workflow of [deploy, destroy, read('check.yml')]) {
    for (const [, action] of workflow.matchAll(/uses: (\S+)/g)) assert.match(action!, /@[0-9a-f]{40}$/);
  }
});
