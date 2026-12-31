import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, keyFromTemplate, record, verify, type Context } from '../lib/release.ts';

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set.`);
  return value;
}

const context: Context = {
  aws: (args) => execFileSync('aws', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
  bucket: env('ASSET_BUCKET'),
  log: console.log,
  sleep,
};

try {
  switch (process.argv[2]) {
    case 'record':
      record(context, keyFromTemplate(readFileSync('cdk.out/my-test-app.template.json', 'utf8')));
      break;
    case 'verify':
      await verify(context, env('BINARY_SHA256'));
      break;
    case 'cleanup':
      cleanup(context, env('GITHUB_SHA'));
      break;
    default:
      throw new Error('Usage: node scripts/release.ts record|verify|cleanup');
  }
} catch (error) {
  console.error(`::error::${(error as Error).message.trim().replaceAll('\n', ' ')}`);
  process.exit(1);
}
