#!/usr/bin/env node
import process from 'node:process';
import { QwenLocalModelClient } from '../dist/adapters/local-model-client.js';

let endpoint = process.env.JJ_MEMORY_TS_LOCAL_ENDPOINT?.trim() || '';
let model = process.env.JJ_MEMORY_TS_LOCAL_MODEL?.trim() || 'qwen2.5-3b-instruct';
let smoke = false;
for (let i = 2; i < process.argv.length; i += 1) {
  const a = process.argv[i];
  if (a === '--endpoint') endpoint = process.argv[++i] || '';
  else if (a === '--model') model = process.argv[++i] || model;
  else if (a === '--smoke') smoke = true;
  else if (a === '--help' || a === '-h') {
    console.log('usage: node scripts/check-local-model.mjs [--endpoint URL] [--model NAME] [--smoke]');
    process.exit(0);
  }
}
if (!endpoint) {
  console.log('LOCAL_MODEL_NOT_CONFIGURED: set JJ_MEMORY_TS_LOCAL_ENDPOINT (and JJ_MEMORY_TS_LOCAL_MODEL), then restart AstrBot.');
  console.log('No endpoint was contacted; request-side injection is unaffected, candidate-output checks use deterministic rules only (degraded).');
  process.exit(0);
}
const client = new QwenLocalModelClient({ endpoint, model });
console.log('endpoint=' + endpoint + ' model=' + model);
const healthy = await client.isHealthy();
if (!healthy) {
  console.log('UNHEALTHY: GET ' + endpoint + '/health failed or returned non-2xx.');
  process.exit(1);
}
console.log('HEALTHY: endpoint reachable. Restart AstrBot so bridge.health.leakCheckerHealthy becomes true and egress is enabled.');
if (!smoke) process.exit(0);
const probe = await client.runFencedJsonTask({
  task: 'Return a JSON object matching the schema. No commentary.',
  schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
  data: { probe: true },
});
if (!probe.ok) { console.log('SMOKE_FAILED: ' + probe.reason); process.exit(2); }
console.log('SMOKE_OK: strict JSON schema response accepted.');
