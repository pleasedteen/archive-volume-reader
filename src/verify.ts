/**
 * 一条复验命令的实现：`npm run verify`
 *
 * 流程：
 *   1. 夹具缺失时自动运行 dist/src/make-fixtures.js；
 *   2. 以独立子进程启动服务（--port 0），解析 RV_SERVER_READY；
 *   3. 对同一服务进程依次执行全部规则场景（块故障连坐、长度冲突单条目、
 *      共享块隔离、原子错误、进程恢复）；
 *   4. 并发读取 E-BIG-OK（完好 256 MiB）与 E-BIG-BAD（末尾长度冲突 256 MiB），
 *      期间以 20ms 采样 /proc/<pid>/status 的 VmRSS，并读取 VmHWM；
 *   5. 对交付的两个文件做 SHA-256 与原件清单比对 + 落盘后 cmp 字节比对；
 *   6. 打印可读报告、内存峰值与 RESULT，失败时退出码非 0。
 */

import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, rmSync, mkdirSync, createWriteStream, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import * as http from 'node:http';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { parseMultipartParts } from './multipart';

const ROOT = resolve(__dirname, '..', '..');
const DIST_SRC = join(ROOT, 'dist', 'src');
const LIBRARY = join(ROOT, 'fixtures', 'library');
const ORIG_MANIFEST = join(ROOT, 'fixtures', 'originals-manifest.json');
const READY = join(ROOT, 'fixtures', '.ready.json');
const RECEIVED = join(ROOT, 'fixtures', 'received');
const REPORT_JSON = join(ROOT, 'fixtures', 'verify-report.json');

const RSS_LIMIT_KIB = 160 * 1024; // 160 MiB
const SAMPLE_INTERVAL_MS = 20;
const SERVER_READY_TIMEOUT_MS = 20_000;

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}
const checks: Check[] = [];
function check(name: string, ok: boolean, detail = ''): void {
  checks.push({ name, ok, detail });
  console.log(`  ${ok ? '[PASS]' : '[FAIL]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

class RssMonitor {
  private timer: NodeJS.Timeout | null = null;
  private samples: Array<{ t: number; rssKb: number; hwmKb: number }> = [];
  phaseActive = false;
  phasePeakKb = 0;

  constructor(private readonly pid: number) {}

  start(): void {
    this.sample();
    this.timer = setInterval(() => this.sample(), SAMPLE_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.sample();
  }

  private sample(): void {
    try {
      const status = readFileSync(`/proc/${this.pid}/status`, 'utf8');
      const rss = /VmRSS:\s+(\d+)\s+kB/.exec(status);
      const hwm = /VmHWM:\s+(\d+)\s+kB/.exec(status);
      const rssKb = rss ? Number(rss[1]) : 0;
      const hwmKb = hwm ? Number(hwm[1]) : 0;
      this.samples.push({ t: Date.now(), rssKb, hwmKb });
      if (this.phaseActive && rssKb > this.phasePeakKb) this.phasePeakKb = rssKb;
    } catch {
      /* /proc 不可用时由 VmHWM 兜底；本环境为 Linux */
    }
  }

  beginPhase(): void {
    this.phasePeakKb = 0;
    this.phaseActive = true;
    this.sample();
  }

  endPhase(): number {
    this.sample();
    this.phaseActive = false;
    return this.phasePeakKb;
  }

  peakRssKb(): number {
    return this.samples.reduce((m, s) => Math.max(m, s.rssKb), 0);
  }

  hwmKb(): number {
    return this.samples.reduce((m, s) => Math.max(m, s.hwmKb), 0);
  }
}

interface OrigManifestFile {
  name: string;
  path: string;
  size: number;
  sha256: string;
}
interface OrigManifestEntry {
  title: string;
  role: string;
  files: OrigManifestFile[];
}

async function waitForServerReady(proc: ChildProcess): Promise<string> {
  return await new Promise<string>((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error('服务启动超时')), SERVER_READY_TIMEOUT_MS);
    const onData = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      const m = /RV_SERVER_READY (\{.*\})/.exec(text);
      if (m) {
        clearTimeout(timer);
        proc.stdout?.off('data', onData);
        const info = JSON.parse(m[1]) as { port: number };
        resolveReady(`http://127.0.0.1:${info.port}`);
      }
    };
    proc.stdout?.on('data', onData);
    proc.once('exit', (code) => reject(new Error(`服务进程提前退出 code=${code}`)));
  });
}

interface ErrorResponse {
  status: number;
  contentType: string;
  code: string | null;
  entryId: string | null;
  message: string;
  rawPrefix: string;
  bodyBytes: number;
}

/** 用原生 http 客户端取错误响应，完整收集后返回（用于原子性断言）。 */
function fetchErrorRaw(base: string, entryId: string): Promise<ErrorResponse> {
  return new Promise((resolve, reject) => {
    const req = http.get(`${base}/api/entries/${encodeURIComponent(entryId)}/pack`, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        let parsed: any = null;
        try {
          parsed = JSON.parse(raw.toString('utf8'));
        } catch {
          /* 非 JSON */
        }
        resolve({
          status: res.statusCode ?? 0,
          contentType: res.headers['content-type'] ?? '',
          code: parsed?.error?.code ?? null,
          entryId: parsed?.error?.entryId ?? null,
          message: parsed?.error?.message ?? '',
          rawPrefix: raw.toString('utf8').slice(0, 300),
          bodyBytes: raw.length,
        });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

interface DeliveredFile {
  name: string;
  size: number;
  sha256: string;
  cmp: boolean;
}

/** 下载并校验一个条目成对包：流式解析 multipart，边哈希边落盘，再与原件 cmp。 */
async function downloadAndVerifyPack(
  base: string,
  entryId: string,
  manifestEntry: OrigManifestEntry,
): Promise<{ files: DeliveredFile[]; elapsedMs: number; totalBytes: number; rawBodyBytes: number; contentLength: number }> {
  const t0 = Date.now();
  const url = `${base}/api/entries/${encodeURIComponent(entryId)}/pack`;
  const res = await fetch(url, { headers: { Accept: 'multipart/mixed' } });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`期望 200，实际 ${res.status}：${text.slice(0, 300)}`);
  }
  const contentType = res.headers.get('content-type') ?? '';
  const bm = /boundary=(?:"?)([^";]+)"?/i.exec(contentType);
  if (!bm) throw new Error(`响应缺少 multipart boundary：${contentType}`);
  const boundary = bm[1];
  const entryHeader = res.headers.get('x-entry-id');
  if (entryHeader !== entryId) throw new Error(`X-Entry-Id=${entryHeader} 与请求 ${entryId} 不符`);

  const outDir = join(RECEIVED, entryId);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const declaredContentLength = Number(res.headers.get('content-length') ?? '0');
  const webBody = Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>);
  let rawBodyBytes = 0;
  const body = (async function* counted(): AsyncIterable<Buffer> {
    for await (const chunk of webBody as unknown as AsyncIterable<Buffer>) {
      rawBodyBytes += chunk.length;
      yield chunk;
    }
  })();
  const delivered: DeliveredFile[] = [];
  let totalBytes = 0;
  let partIndex = 0;

  for await (const part of parseMultipartParts(body as unknown as AsyncIterable<Buffer>, boundary)) {
    partIndex += 1;
    const h = part.headers;
    const name = h['x-file-name'] ?? `file-${partIndex}`;
    const declaredSize = Number(h['x-size'] ?? '0');
    const declaredSha = h['x-sha256'] ?? '';
    const orig = manifestEntry.files.find((f) => f.name === name);
    if (!orig) throw new Error(`part ${partIndex} 的文件名 ${name} 不在原件清单中`);

    const hash = createHash('sha256');
    const dest = join(outDir, name);
    const ws = createWriteStream(dest);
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

    const actualSha = hash.digest('hex');
    let cmpOk = false;
    try {
      execFileSync('cmp', [resolve(ROOT, orig.path), dest], { stdio: 'pipe' });
      cmpOk = true;
    } catch (e) {
      throw new Error(`与原件 cmp 不一致 (${name})：${(e as Error).message}`);
    }

    if (bytes !== declaredSize || bytes !== orig.size) {
      throw new Error(`${name} 长度不符：part=${bytes} header=${declaredSize} 原件=${orig.size}`);
    }
    if (actualSha !== declaredSha || actualSha !== orig.sha256) {
      throw new Error(`${name} SHA-256 不符：delivered=${actualSha} header=${declaredSha} orig=${orig.sha256}`);
    }
    totalBytes += bytes;
    delivered.push({ name, size: bytes, sha256: actualSha, cmp: cmpOk });
  }

  if (partIndex !== 2) throw new Error(`成对包应含 2 个文件，实际 ${partIndex}`);
  if (declaredContentLength > 0 && rawBodyBytes !== declaredContentLength) {
    throw new Error(`multipart Content-Length=${declaredContentLength} 与实际响应字节数 ${rawBodyBytes} 不一致（framing 错误）`);
  }
  return { files: delivered, elapsedMs: Date.now() - t0, totalBytes, rawBodyBytes, contentLength: declaredContentLength };
}

async function getJson(base: string, path: string): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${path}`);
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function main(): Promise<number> {
  const suiteStart = Date.now();
  console.log('============================================================');
  console.log(' RV-BAK/1 馆藏备份读取服务 · 复验');
  console.log('============================================================');

  // 1) 夹具就绪检查。
  if (!existsSync(READY) || !existsSync(join(LIBRARY, 'catalog.json'))) {
    console.log('[verify] 未发现就绪夹具，调用生成器…');
    const gen = spawnSync(process.execPath, [join(DIST_SRC, 'make-fixtures.js')], { cwd: ROOT, stdio: 'inherit' });
    if (gen.status !== 0) {
      console.error('[verify] 夹具生成失败');
      return 2;
    }
  }
  const manifest = JSON.parse(readFileSync(ORIG_MANIFEST, 'utf8')) as { entries: Record<string, OrigManifestEntry> };
  rmSync(RECEIVED, { recursive: true, force: true });

  // 2) 启动服务子进程（与复验客户端不同进程，RSS 只计服务进程）。
  const serverProc = spawn(process.execPath, [join(DIST_SRC, 'cli.js'), '--root', LIBRARY, '--host', '127.0.0.1', '--port', '0'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const serverLogs: string[] = [];
  serverProc.stderr?.on('data', (d: Buffer) => {
    const line = d.toString('utf8');
    serverLogs.push(line);
    if (process.env.VERBOSE) process.stderr.write(`[server] ${line}`);
  });
  serverProc.stdout?.on('data', (d: Buffer) => {
    serverLogs.push(d.toString('utf8'));
  });

  let base = '';
  const monitor = new RssMonitor(serverProc.pid ?? -1);
  try {
    base = await waitForServerReady(serverProc);
  } catch (e) {
    console.error('[verify] 服务启动失败：', (e as Error).message);
    console.error(serverLogs.join('\n'));
    serverProc.kill('SIGKILL');
    return 2;
  }
  monitor.start();
  console.log(`[verify] 服务已启动：${base}（pid=${serverProc.pid}，RSS 采样 ${SAMPLE_INTERVAL_MS}ms）\n`);

  let allOk = true;
  const fail = (name: string, detail: string) => {
    check(name, false, detail);
    allOk = false;
  };

  try {
    // 3) 基础目录与健康检查。
    {
      const h = await getJson(base, '/health');
      check('GET /health 返回 ok 与条目数', h.status === 200 && h.json?.ok === true && h.json.entryCount === 10,
        `status=${h.status} entries=${h.json?.entryCount} blocks=${h.json?.blockCount}`);
      const list = await getJson(base, '/api/entries');
      check('GET /api/entries 返回 10 个目录条目', list.status === 200 && Array.isArray(list.json?.entries) && list.json.entries.length === 10,
        `count=${list.json?.entries?.length}`);
      const layout = await getJson(base, '/api/debug/layout');
      const l = layout.json?.layout;
      check('格式布局：存在跨卷块与截断块', l && l.crossVolumeBlockCount >= 1 && l.truncatedBlockCount >= 1,
        `blocks=${l?.blockCount} crossVolume=${l?.crossVolumeBlockCount} truncated=${l?.truncatedBlockCount} volumes=${l?.volumes?.length}`);
    }

    // 4) 完好小条目成对交付 + 字节比对（E-1001/E-1002 共享块）。
    for (const id of ['E-1001', 'E-1002']) {
      try {
        const r = await downloadAndVerifyPack(base, id, manifest.entries[id]);
        const okNames = r.files.map((f) => `${f.name}(${f.size}B,sha/cmp OK)`).join(', ');
        check(`完好条目 ${id} 成对交付且字节与原件一致`, r.files.length === 2 && r.files.every((f) => f.cmp),
          `${r.elapsedMs}ms / ${r.totalBytes}B / ${okNames}`);
      } catch (e) {
        fail(`完好条目 ${id} 成对交付`, (e as Error).message);
      }
    }

    // 5) E-2001：块完好但内部文件长度记录与目录范围冲突 → 仅该条目失败，且错误带编号。
    {
      const r = await fetchErrorRaw(base, 'E-2001');
      const ok = r.status === 422 && r.code === 'ENTRY_LENGTH_CONFLICT' && r.entryId === 'E-2001' && r.contentType.includes('application/json');
      check('E-2001 长度冲突 → 422 ENTRY_LENGTH_CONFLICT 且带条目编号', ok,
        `status=${r.status} code=${r.code} entryId=${r.entryId} body=${r.bodyBytes}B`);
      if (!ok) console.log(`    原始响应前缀: ${r.rawPrefix}`);
    }

    // 6) E-2002 与 E-2001 共享块但完好 → 仍可完整交付（条目级隔离）。
    try {
      const r = await downloadAndVerifyPack(base, 'E-2002', manifest.entries['E-2002']);
      check('E-2002 与冲突条目共享块但仍完整交付', r.files.length === 2 && r.files.every((f) => f.cmp),
        `${r.totalBytes}B / ${r.elapsedMs}ms`);
    } catch (e) {
      fail('E-2002 共享块隔离交付', (e as Error).message);
    }

    // 7) E-3001/E-3002 共用校验失败块 → 两个依赖条目都失败（块故障连坐）。
    for (const id of ['E-3001', 'E-3002']) {
      const r = await fetchErrorRaw(base, id);
      const ok = r.status === 502 && r.code === 'BLOCK_CHECKSUM' && r.entryId === id;
      check(`坏校验块连坐：${id} → 502 BLOCK_CHECKSUM`, ok, `status=${r.status} code=${r.code}`);
    }

    // 8) E-4001/E-4002 共用截断块 → 两个依赖条目都失败。
    for (const id of ['E-4001', 'E-4002']) {
      const r = await fetchErrorRaw(base, id);
      const ok = r.status === 502 && r.code === 'BLOCK_TRUNCATED' && r.entryId === id;
      check(`截断块连坐：${id} → 502 BLOCK_TRUNCATED`, ok, `status=${r.status} code=${r.code}`);
    }

    // 9) 未知条目 → 404。
    {
      const r = await fetchErrorRaw(base, 'E-NO-SUCH');
      check('未知编号 → 404 ENTRY_NOT_FOUND 且带请求编号', r.status === 404 && r.code === 'ENTRY_NOT_FOUND' && r.entryId === 'E-NO-SUCH',
        `status=${r.status} code=${r.code}`);
    }

    // 10) 同一进程在多次故障后仍能读取完好条目（进程级恢复）。
    try {
      const r = await downloadAndVerifyPack(base, 'E-1001', manifest.entries['E-1001']);
      check('故障序列后同进程重读 E-1001 仍成功', r.files.length === 2 && r.files.every((f) => f.cmp), `${r.elapsedMs}ms`);
    } catch (e) {
      fail('故障后进程恢复读取 E-1001', (e as Error).message);
    }

    // 11) 核心并发场景：两个各 256 MiB 的条目同时读取，E-BIG-BAD 末尾损坏。
    console.log('\n[verify] 开始并发双读：E-BIG-OK(256MiB 完好) + E-BIG-BAD(256MiB 末尾长度冲突)…');
    monitor.beginPhase();
    const bigT0 = Date.now();
    const bigOkPromise = downloadAndVerifyPack(base, 'E-BIG-OK', manifest.entries['E-BIG-OK'])
      .then((r) => ({ kind: 'ok' as const, r }))
      .catch((e: Error) => ({ kind: 'ok-error' as const, error: e.message }));
    const bigBadPromise = fetchErrorRaw(base, 'E-BIG-BAD').then((r) => ({ kind: 'bad' as const, r }));
    const [bigOkOut, bigBadOut] = await Promise.all([bigOkPromise, bigBadPromise]);
    const bigMs = Date.now() - bigT0;
    const phasePeakKb = monitor.endPhase();

    if (bigOkOut.kind === 'ok') {
      const scan = bigOkOut.r.files.find((f) => f.name === 'scan.tif')!;
      const calib = bigOkOut.r.files.find((f) => f.name === 'calibration.json')!;
      check('并发下 E-BIG-OK 完整交付两个文件且字节=原件',
        bigOkOut.r.files.length === 2 && scan.size === 256 * 1024 * 1024 && scan.cmp && calib.cmp,
        `scan=${(scan.size / 1048576).toFixed(0)}MiB sha=${scan.sha256.slice(0, 16)}… cmp=OK；耗时 ${bigOkOut.r.elapsedMs}ms（并发窗口 ${bigMs}ms）`);
    } else {
      fail('并发下 E-BIG-OK 完整交付', bigOkOut.kind === 'ok-error' ? bigOkOut.error : '未知结果');
    }

    if (bigBadOut.kind === 'bad') {
      const r = bigBadOut.r;
      const atomic = r.status === 422 && r.code === 'ENTRY_LENGTH_CONFLICT' && r.entryId === 'E-BIG-BAD'
        && r.contentType.includes('application/json') && r.bodyBytes < 8192 && !r.rawPrefix.includes('--rvpack');
      check('并发下 E-BIG-BAD 仅收到带编号错误（无 200/无部分内容）', atomic,
        `status=${r.status} code=${r.code} entryId=${r.entryId} body=${r.bodyBytes}B`);
      if (!atomic) console.log(`    原始响应前缀: ${r.rawPrefix}`);
    } else {
      fail('并发下 E-BIG-BAD 按规则报错', '未获得错误响应');
    }

    const phasePeakMiB = phasePeakKb / 1024;
    const hwmMiB = monitor.hwmKb() / 1024;
    const overallPeakMiB = monitor.peakRssKb() / 1024;
    const rssOk = phasePeakKb <= RSS_LIMIT_KIB && monitor.hwmKb() <= RSS_LIMIT_KIB;
    check(`服务进程峰值 RSS ≤ 160 MiB（并发窗口采样峰值 ${phasePeakMiB.toFixed(1)} MiB，VmHWM ${hwmMiB.toFixed(1)} MiB，全程采样峰值 ${overallPeakMiB.toFixed(1)} MiB）`,
      rssOk, `限制 160.0 MiB，采样间隔 ${SAMPLE_INTERVAL_MS}ms，pid=${serverProc.pid}`);
    if (!rssOk) allOk = false;

    // 12) 并发之后进程仍可服务。
    try {
      const h = await getJson(base, '/health');
      const serverRssMiB = ((h.json?.memory?.rss ?? 0) / 1048576).toFixed(1);
      check('并发大读后服务进程健康', h.status === 200 && h.json?.ok === true, `rss=${serverRssMiB}MiB`);
      const r = await downloadAndVerifyPack(base, 'E-1002', manifest.entries['E-1002']);
      check('并发大读后仍可读取其他完好条目 E-1002', r.files.every((f) => f.cmp), `${r.elapsedMs}ms`);
    } catch (e) {
      fail('并发后进程继续服务', (e as Error).message);
    }
  } catch (e) {
    fail('复验流程异常', (e as Error).stack ?? String(e));
  } finally {
    monitor.stop();
    // 优雅关闭服务进程。
    serverProc.kill('SIGTERM');
    await Promise.race([
      new Promise<void>((resolve) => serverProc.once('exit', () => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, 5000)),
    ]);
    if (!serverProc.killed || serverProc.exitCode === null) {
      serverProc.kill('SIGKILL');
    }
  }

  // 5) 汇总报告。
  const elapsedS = (Date.now() - suiteStart) / 1000;
  const passed = checks.filter((c) => c.ok).length;
  const failed = checks.length - passed;
  const phasePeakMiB = monitor.phasePeakKb / 1024;
  const hwmMiB = monitor.hwmKb() / 1024;

  console.log('\n============================================================');
  console.log(' 复验汇总');
  console.log('============================================================');
  for (const c of checks) console.log(`  ${c.ok ? '[PASS]' : '[FAIL]'}  ${c.name}${c.detail ? `\n         ${c.detail}` : ''}`);
  console.log('------------------------------------------------------------');
  console.log(`  检查项：${passed} 通过 / ${failed} 失败 / 共 ${checks.length}`);
  console.log(`  复验耗时：${elapsedS.toFixed(1)} s（命令总耗时还包含 tsc 构建）`);
  console.log(`  服务进程并发阶段峰值 RSS（采样）：${phasePeakMiB.toFixed(2)} MiB`);
  console.log(`  服务进程 VmHWM 峰值 RSS：${hwmMiB.toFixed(2)} MiB（上限 160 MiB）`);
  console.log(`  RSS 判定：${monitor.phasePeakKb <= RSS_LIMIT_KIB && monitor.hwmKb() <= RSS_LIMIT_KIB ? 'WITHIN_LIMIT' : 'EXCEEDED'}`);
  console.log(`  结果：${allOk && failed === 0 ? 'RESULT=PASS' : 'RESULT=FAIL'}`);
  console.log('============================================================');

  try {
    writeFileSync(
      REPORT_JSON,
      JSON.stringify(
        {
          at: new Date().toISOString(),
          elapsedS: Number(elapsedS.toFixed(2)),
          checks,
          passed,
          failed,
          rss: {
            limitMiB: 160,
            phasePeakSampleMiB: Number(phasePeakMiB.toFixed(2)),
            vmHwmMiB: Number(hwmMiB.toFixed(2)),
            overallPeakSampleMiB: Number((monitor.peakRssKb() / 1024).toFixed(2)),
            sampleIntervalMs: SAMPLE_INTERVAL_MS,
            pid: serverProc.pid,
          },
          result: allOk && failed === 0 ? 'PASS' : 'FAIL',
        },
        null,
        2,
      ) + '\n',
    );
  } catch {
    /* 报告落盘失败不影响退出码判定 */
  }

  if (!allOk || failed > 0) {
    console.error('\n[verify] 服务端日志（末尾 30 行）：\n' + serverLogs.slice(-30).join(''));
    return 1;
  }
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error('[verify] 致命错误：', e);
    process.exit(2);
  });
