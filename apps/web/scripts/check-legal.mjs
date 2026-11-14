// Fails a production build while the public pages still contain unfilled REPLACE_WITH_* placeholders, so a
// privacy policy with "REPLACE_WITH_YOUR_NAME" on it can never be published by accident.
// Active on Vercel (VERCEL=1) or when CHECK_LEGAL=1; locally it only warns.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const files = ['public/privacy.html', 'public/terms.html'];
const root = fileURLToPath(new URL('..', import.meta.url));
const strict = Boolean(process.env.VERCEL) || process.env.CHECK_LEGAL === '1';

const problems = [];
for (const f of files) {
  const text = readFileSync(root + f, 'utf8');
  const found = [...new Set(text.match(/REPLACE_WITH_[A-Z_]+/g) ?? [])];
  if (found.length) problems.push(`${f}: ${found.join(', ')}`);
}

if (problems.length === 0) {
  console.log('legal pages: no placeholders left');
} else if (strict) {
  console.error('\nBuild stopped: fill in the placeholders on the public legal pages before publishing:\n  ' + problems.join('\n  '));
  process.exit(1);
} else {
  console.warn('\nNote: placeholders still present (the production build will refuse to run until they are filled):\n  ' + problems.join('\n  ') + '\n');
}
