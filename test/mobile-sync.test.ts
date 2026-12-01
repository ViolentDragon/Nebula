import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, X509Certificate } from 'node:crypto';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepository } from '../src/main/db';
import { MobileSync } from '../src/main/mobile-sync';
import { scanSource } from '../src/main/scan/scanner';
import { LocalProvider } from '../src/main/sources/local';
import { decryptSecret } from '../src/main/sources/secrets';
import type { StorageSource } from '../src/shared/types';

function call(address: string, path: string, cert: string, token?: string, options: { range?: string; body?: unknown } = {}) {
  return new Promise<{ status: number; body: Buffer; range?: string }>((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = 'Bearer ' + token;
    if (options.range) headers['Range'] = options.range;
    const body = options.body ? JSON.stringify(options.body) : undefined;
    if (body) headers['Content-Type'] = 'application/json';
    const req = request(address + path, { ca: cert, method: body ? 'POST' : 'GET', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks), range: res.headers['content-range'] }));
    });
    req.setTimeout(6000, () => req.destroy(new Error('Mobile sync request timed out')));
    req.on('error', reject);
    req.end(body);
  });
}

test('Mobile HTTPS pairing uses the same catalog and saves resumable progress', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'nebula-mobile-test-'));
  const repo = createRepository(join(folder, 'nebula.db'));
  let notifications = 0;
  const source: StorageSource = {
    id: 'mobile-test-local', kind: 'local', name: 'Test', config: { kind: 'local', roots: [folder] },
    enabled: true, createdAt: Date.now(), lastScanAt: null, lastScanCount: 0, lastError: null,
  };
  const provider = new LocalProvider([folder]);
  const service = new MobileSync({
    repo, providerFor: () => provider, artwork: async () => 'data:image/png;base64,YWJj',
    isVideo: (item) => item.ext === 'mp4', onProgress: () => { notifications++; },
  });
  try {
    const first = join(folder, 'Mobile Program.S01E01.mp4');
    writeFileSync(first, 'abcdefghij');
    copyFileSync(first, join(folder, 'Mobile Program.S02E02.mp4'));
    repo.insertSource(source);
    await scanSource({ source, provider, repo, ignorePatterns: [] });

    assert.equal(service.status().enabled, false);
    const status = await service.start('127.0.0.1');
    const data = JSON.parse(Buffer.from(status.code!.split('/').at(-1)!, 'base64url').toString('utf8'));
    const cert = JSON.parse(decryptSecret(repo.getSetting('mobileSync') as string)).cert as string;
    assert.equal(data.sha256, createHash('sha256').update(new X509Certificate(cert).raw).digest('hex'));
    const host = data.url as string;
    const token = data.token as string;
    assert.equal((await call(host, '/v1/catalog', cert)).status, 401);
    assert.equal((await call(host, '/v1/catalog', cert, 'bad')).status, 401);
    const catalog = JSON.parse((await call(host, '/v1/catalog?search=Mobile+Program', cert, token)).body.toString());
    assert.equal(catalog.total, 1);
    assert.equal(catalog.items[0].seasonCount, 2);
    const serial = JSON.parse((await call(host, '/v1/series?key=' + encodeURIComponent(catalog.items[0].seriesKey), cert, token)).body.toString());
    assert.equal(serial.items.length, 2);
    assert.equal(serial.items[0].path, undefined);
    const id = serial.items[1].id as string;
    const play = JSON.parse((await call(host, '/v1/play?id=' + id, cert, token)).body.toString());
    assert.equal(play.position, 0);
    assert.equal(play.stream, '/v1/stream?id=' + id);
    const range = await call(host, play.stream, cert, token, { range: 'bytes=2-5' });
    assert.equal(range.status, 206);
    assert.equal(range.range, 'bytes 2-5/10');
    assert.equal(range.body.toString(), 'cdef');
    assert.equal((await call(host, play.stream, cert, token, { range: 'bytes=90-' })).status, 416);
    assert.equal((await call(host, '/v1/artwork?id=' + id, cert, token)).body.toString(), 'abc');

    const progress = await call(host, '/v1/progress', cert, token, { body: { id, position: 29, duration: 120 } });
    assert.equal(progress.status, 200);
    assert.equal(repo.continueWatching(1)[0]?.record.position, 29);
    assert.equal(notifications, 1);
    const continued = JSON.parse((await call(host, '/v1/continue', cert, token)).body.toString());
    assert.equal(continued.items[0].id, id);
    assert.equal(continued.items[0].position, 29);
    await service.stop();
    const replacement = await service.start('127.0.0.1');
    assert.equal(replacement.url, host);
    assert.equal((await call(host, '/v1/info', cert, token)).status, 401);
  } finally {
    await service.stop();
    repo.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
