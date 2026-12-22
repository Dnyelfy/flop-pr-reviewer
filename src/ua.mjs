// Names this tool in every HTTP request it makes (Flop's gateway, faucet, mailbox, directory and miners), so Flop can
// see "flop-pr-reviewer" in its logs. Only the tool's name and version go out, nothing about the user.
// Imported first by each entry script; a request that already sets its own User-Agent keeps it.
import { readFileSync } from 'node:fs';

let version = '0';
try { version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version; } catch {}
export const USER_AGENT = `flop-pr-reviewer/${version} (+https://github.com/Dnyelfy/flop-pr-reviewer)`;

const original = globalThis.fetch;
if (original && !original.flopNamed) {
  const named = (input, init = {}) => {
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!headers.has('user-agent')) headers.set('user-agent', USER_AGENT);
    return original(input, { ...init, headers });
  };
  named.flopNamed = true;
  globalThis.fetch = named;
}
