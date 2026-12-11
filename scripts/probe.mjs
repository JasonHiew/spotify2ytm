// Purpose: print the resolver's JSON for one real input. Session: 20261211_140633_4d999b
// Usage: node scripts/probe.mjs "https://open.spotify.com/track/<id>?si=..."

import { ApiError } from '../lib/http.mjs';
import { resolveInput } from '../lib/resolve.mjs';

const query = process.argv.slice(2).join(' ').trim();

if (!query) {
  console.error('Usage: node scripts/probe.mjs "<spotify url|uri|id|text>"');
  process.exit(2);
}

try {
  const result = await resolveInput(query);
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  const body =
    error instanceof ApiError
      ? { code: error.code, message: error.message }
      : { code: 'UPSTREAM', message: error?.message || 'Unknown error' };
  console.log(JSON.stringify({ error: body }, null, 2));
  process.exit(1);
}
