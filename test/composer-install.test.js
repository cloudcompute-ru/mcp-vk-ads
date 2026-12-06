import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

test('clean Composer dist install ships the runtime without invoking npm/node/git hooks', () => {
  const temp = mkdtempSync(join(tmpdir(), 'vk-composer-install-'));
  const root = fileURLToPath(new URL('..', import.meta.url));
  const binary = process.env.COMPOSER_BINARY || 'composer';
  const command = binary.endsWith('.phar') ? (process.env.PHP_BINARY || 'php') : binary;
  const prefix = binary.endsWith('.phar') ? [binary] : [];
  const execute = (args, cwd, extra = {}) => {
    const result = spawnSync(command, [...prefix, ...args], { cwd, encoding: 'utf8', env: { ...process.env,
      COMPOSER_HOME: join(temp, 'home'), COMPOSER_CACHE_DIR: join(temp, 'cache'), COMPOSER_DISABLE_NETWORK: '1', ...extra } });
    assert.equal(result.status, 0, (result.stdout || '') + (result.stderr || '') + String(result.error || ''));
  };
  try {
    execute(['validate', '--strict', '--no-check-publish'], root);
    execute(['archive', '--format=zip', '--dir=' + temp, '--file=vk-runtime'], root);
    const app = join(temp, 'app'); mkdirSync(app);
    const pkg = JSON.parse(readFileSync(join(root, 'composer.json')));
    writeFileSync(join(app, 'composer.json'), JSON.stringify({ name: 'fixture/consumer', require: { [pkg.name]: '0.1.0' },
      repositories: [{ type: 'package', package: { ...pkg, version: '0.1.0', dist: { type: 'zip', url: 'file://' + join(temp, 'vk-runtime.zip') } } }, { 'packagist.org': false }] }));
    const blocked = join(temp, 'blocked'); mkdirSync(blocked);
    for (const name of ['npm', 'npx', 'node', 'git']) writeFileSync(join(blocked, name), '#!/bin/sh\necho "Unexpected install command" >&2\nexit 99\n', { mode: 0o755 });
    execute(['install', '--no-interaction', '--no-progress', '--prefer-dist'], app, { PATH: blocked + ':' + process.env.PATH });
    const installed = resolve(app, 'vendor/cloudcompute/vk-ads-mcp/runtime/managed-stdio.mjs');
    assert.deepEqual(readFileSync(installed), readFileSync(join(root, 'runtime/managed-stdio.mjs')));
    assert.deepEqual(JSON.parse(readFileSync(join(app, 'vendor/cloudcompute/vk-ads-mcp/composer.json'))), pkg);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
