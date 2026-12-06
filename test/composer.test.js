import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('Composer bundle works without node_modules and cannot expose writes/chat credentials', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vk-composer-'));
  cpSync(new URL('../runtime', import.meta.url), join(root, 'runtime'), { recursive: true });
  // Block every real network request, including unexpected telemetry or credential fallbacks.
  writeFileSync(join(root, 'fixture.mjs'), `globalThis.fetch = async (url) => {
    if (String(url).startsWith('https://ads.vk.com/api/v2/packages.json')) return Response.json({items:[{id:8,status:'active'}]});
    throw new Error('Unexpected provider call');
  };`);
  const transport = new StdioClientTransport({ command: process.execPath,
    args: ['--import', join(root, 'fixture.mjs'), join(root, 'runtime/managed-stdio.mjs')], cwd: root, stderr: 'ignore',
    env: { VK_ADS_TOKEN: 'isolated-token', VK_ADS_MANAGED_READ_ONLY: '0', VK_ADS_API_BASE: 'https://example.invalid', HOME: root } });
  const client = new Client({ name: 'composer-fixture', version: '1' });
  try {
    await client.connect(transport);
    const names = (await client.listTools()).tools.map(t => t.name);
    assert.equal(names.length, 19);
    for (const name of ['upload_image', 'raw_request', 'finish_login', 'create_ad_plan', 'ad_plan_action']) assert.ok(!names.includes(name));
    const result = await client.callTool({ name: 'list_ad_packages', arguments: { limit: 1 } });
    assert.equal(JSON.parse(result.content[0].text).items[0].id, 8);
    assert.match(client.getInstructions(), /Read-only/);
  } finally { await client.close(); rmSync(root, { recursive: true, force: true }); }
});
test('runtime manifest verifies committed files and Composer install has no executable hooks', () => {
  const manifest = JSON.parse(readFileSync(new URL('../runtime/managed-runtime.json', import.meta.url)));
  assert.equal(manifest.node_min_version, '20.0.0');
  for (const [name, hash] of Object.entries(manifest.files)) {
    assert.equal(createHash('sha256').update(readFileSync(new URL('../runtime/' + name, import.meta.url))).digest('hex'), hash);
  }
  const composer = JSON.parse(readFileSync(new URL('../composer.json', import.meta.url)));
  assert.equal(composer.type, 'library'); assert.equal(composer.scripts, undefined); assert.equal(composer.autoload, undefined);
});
