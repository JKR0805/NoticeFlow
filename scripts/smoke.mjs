// Wait for a deployment to be live and ready, or fail.
//   node scripts/smoke.mjs https://demo.example.com [--sha <commit>] [--timeout <seconds>]
// With --sha it also waits until /health reports that commit, so the previous version cannot pass the check.
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { sha: { type: 'string' }, timeout: { type: 'string', default: '600' } } });
const base = positionals[0]?.replace(/\/+$/, '');
if (!base) { console.error('usage: node scripts/smoke.mjs <url> [--sha <commit>] [--timeout <seconds>]'); process.exit(2); }

const EVERY_MS = 5000;
const deadline = Date.now() + Number(values.timeout) * 1000;

async function get(path) {
  try {
    const res = await fetch(base + path, { signal: AbortSignal.timeout(60_000) });
    return { status: res.status, body: await res.json().catch(() => null) };
  } catch (err) {
    return { status: 0, body: null, error: err.cause?.code ?? err.name };
  }
}

let last = '';
let passed = false;
while (!passed) {
  const health = await get('/health');
  const live = health.status === 200 && (!values.sha || health.body?.version === values.sha);
  const ready = live ? await get('/ready') : null;
  const line = `/health ${health.status || health.error} version=${health.body?.version ?? '-'}${ready ? ` | /ready ${ready.status || ready.error} ${JSON.stringify(ready.body?.checks ?? {})}` : ''}`;
  if (line !== last) console.log(line);
  last = line;
  passed = ready?.status === 200;
  if (passed || Date.now() + EVERY_MS > deadline) break;
  await new Promise((r) => setTimeout(r, EVERY_MS));
}
if (passed) console.log('Deployment is live and ready.');
else console.error(`Gave up after ${values.timeout}s${values.sha ? ` waiting for ${values.sha}` : ''}.`);
process.exitCode = passed ? 0 : 1; // not process.exit(): sockets may still be closing
