// Latency breakdown of one notice from the JSON logs of the API and the worker. Prints ids, stages and times only.
//   node scripts/latency.mjs --notice <source id> api.log worker.log
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { notice: { type: 'string' } } });
if (!values.notice || positionals.length === 0) { console.error('usage: node scripts/latency.mjs --notice <source id> <log file>...'); process.exit(2); }

/** PowerShell's `>` can write UTF-16. */
function text(file) {
  const bytes = readFileSync(file);
  return bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString('utf16le') : bytes.toString('utf8');
}

const lines = positionals.flatMap((f) => text(f).split(/\r?\n/)).flatMap((l) => {
  const at = l.indexOf('{'); // tolerate a prefix such as "worker-1 | "
  try { return at < 0 ? [] : [JSON.parse(l.slice(at))]; } catch { return []; }
}).filter((e) => e.notice_id === values.notice && e.stage && e.duration_ms !== undefined).sort((a, b) => a.time.localeCompare(b.time));

if (lines.length === 0) { console.error('No timed log lines for that notice. Is LOG_LEVEL "info" and the id right?'); process.exit(1); }
const start = Date.parse(lines[0].time) - lines[0].duration_ms;
console.log('| Stage | Service | Outcome | Attempt | Duration (ms) | Finished at (s) |\n|---|---|---|---|---:|---:|');
for (const e of lines) {
  console.log(`| ${e.stage}${e.page ? ` (page ${e.page})` : ''} | ${e.service} | ${e.outcome ?? ''} | ${e.attempt ?? ''} | ${e.duration_ms} | ${((Date.parse(e.time) - start) / 1000).toFixed(1)} |`);
}
console.log(`\nRequest ids: ${[...new Set(lines.map((e) => e.request_id).filter(Boolean))].join(', ') || 'none'}`);
