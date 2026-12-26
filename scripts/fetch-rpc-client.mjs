// Downloads the senyap (chatmail/core fork) TypeScript client package,
// pinned to a specific CI release with a SHA-256 check. Installs it to
// vendor/deltachat-jsonrpc-client, which package.json points at through
// "file:" and "overrides", so the app's RPC client and the one inside
// @deltachat/stdio-rpc-server are the same fork build rather than whatever
// npm's registry has. Fails the install on download or checksum error so a
// deploy never silently falls back to a different client.
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

const URL =
  'https://github.com/irvan-putra/senyap/releases/download/jsonrpc-client-20261226-0122/deltachat-jsonrpc-client-2.70.0-dev.tgz';
const SHA256 = '3717d5e9906b9eee20406a9ff72f0b2545aa90005d0f0e008de37c0787b9d3f3';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const vendor = join(root, 'vendor');
const dest = join(vendor, 'deltachat-jsonrpc-client');

if (existsSync(join(dest, 'package.json'))) {
  console.log('[fetch-rpc-client] vendor/deltachat-jsonrpc-client already present, skipping');
  process.exit(0);
}

const res = await fetch(URL, { redirect: 'follow' });
if (!res.ok || !res.body) {
  console.error(`[fetch-rpc-client] download failed: HTTP ${res.status} from ${URL}`);
  process.exit(1);
}
mkdirSync(vendor, { recursive: true });
const tarball = join(vendor, 'deltachat-jsonrpc-client.tgz');
const hash = createHash('sha256');
const out = createWriteStream(tarball);
const body = Readable.fromWeb(res.body);
body.on('data', (chunk) => hash.update(chunk));
await pipeline(body, out);
const got = hash.digest('hex');
if (SHA256 && got !== SHA256) {
  console.error(`[fetch-rpc-client] sha256 mismatch: got ${got}, expected ${SHA256}`);
  process.exit(1);
}

// npm packs under a leading "package/", which is stripped on the way out.
rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });
try {
  execFileSync('tar', ['-xzf', tarball, '-C', dest, '--strip-components=1'], {
    stdio: 'inherit',
  });
} catch (err) {
  console.error(`[fetch-rpc-client] could not unpack ${tarball}: ${err.message}`);
  process.exit(1);
}
rmSync(tarball, { force: true });
console.log(`[fetch-rpc-client] installed senyap deltachat-jsonrpc-client (sha256 ${got})`);
