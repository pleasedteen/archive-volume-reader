/**
 * 命令行成对取回客户端（调用示例，也是 API 用法的可运行说明）：
 *
 *   node dist/src/fetch-cli.js --url http://127.0.0.1:18765 --entry E-1001 --outdir ./downloads
 *
 * 成功时在 <outdir>/<entryId>/ 下保存两个原始文件（scan.tif、calibration.json），
 * 并逐块校验 part 头中的 X-SHA256；条目/块故障时打印带编号的 JSON 错误并以非 0 退出。
 */

import { parseArgs } from 'node:util';
import { mkdirSync, createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { parseMultipartParts } from './multipart';

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      url: { type: 'string', default: 'http://127.0.0.1:18765' },
      entry: { type: 'string' },
      outdir: { type: 'string', default: './downloads' },
    },
    strict: false,
  });
  const base = String(values.url).replace(/\/+$/, '');
  const entryId = String(values.entry ?? '');
  const outRoot = String(values.outdir);
  if (!entryId) {
    console.error('用法: fetch-cli --url <服务地址> --entry <条目编号> --outdir <目录>');
    process.exit(2);
  }

  const url = `${base}/api/entries/${encodeURIComponent(entryId)}/pack`;
  const res = await fetch(url);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    console.error(`取回失败 HTTP ${res.status}：${text}`);
    process.exit(1);
  }
  const contentType = res.headers.get('content-type') ?? '';
  const m = /boundary=(?:"?)([^";]+)"?/i.exec(contentType);
  if (!m) {
    console.error(`响应不是 multipart：${contentType}`);
    process.exit(1);
  }

  const outDir = join(outRoot, entryId);
  mkdirSync(outDir, { recursive: true });
  const body = Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>);
  let count = 0;
  for await (const part of parseMultipartParts(body as unknown as AsyncIterable<Buffer>, m[1])) {
    count += 1;
    const name = part.headers['x-file-name'] ?? `file-${count}`;
    const expectedSha = part.headers['x-sha256'] ?? '';
    const expectedSize = Number(part.headers['x-size'] ?? '0');
    const dest = join(outDir, name);
    const ws = createWriteStream(dest);
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of part.chunks) {
      hash.update(chunk);
      bytes += chunk.length;
      if (!ws.write(chunk)) await once(ws, 'drain');
    }
    await new Promise<void>((resolve, reject) => {
      ws.once('finish', () => resolve());
      ws.once('error', reject);
      ws.end();
    });
    const sha = hash.digest('hex');
    const ok = sha === expectedSha && bytes === expectedSize;
    console.log(`  已保存 ${dest}（${bytes} 字节，SHA-256 ${sha}）${ok ? ' [校验通过]' : ' [校验失败!]'}`);
    if (!ok) process.exit(1);
  }
  console.log(`条目 ${entryId} 的 ${count} 个文件已成对交付到 ${outDir}`);
}

main().catch((e) => {
  console.error('fetch-cli 错误：', e);
  process.exit(1);
});
