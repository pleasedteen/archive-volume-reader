/**
 * 本地夹具生成器（RV-BAK/1）。
 *
 * 生成内容：
 *   fixtures/originals/<entryId>/scan.tif        原始扫描件（大条目各 256 MiB）
 *   fixtures/originals/<entryId>/calibration.json 校色记录
 *   fixtures/originals-manifest.json             原始文件尺寸/SHA-256 清单
 *   fixtures/library/catalog.json                条目目录（范围坐标）
 *   fixtures/library/volumes/vol-*.bin           分卷备份（块帧流切片）
 *   fixtures/.ready.json                         生成完成标记
 *
 * 故障几何（全部由生成器确定性构造，服务端无需任何特殊开关）：
 *   - 块帧跨卷：卷上限 256 KiB，帧写入跨卷边界即被切开；
 *   - 条目跨多块：256 MiB 条目按 4 MiB 块切分（每条 ~64 块）；
 *   - 相邻条目共用块：小条目长度刻意不按块对齐，连续分块使接缝落在块内；
 *   - E-3001/E-3002 共用一个“校验和错误”的块（帧结构完好、SHA-256 不符）；
 *   - E-4001/E-4002 共用最后一个“被截断”的块（最后一卷截去半帧）；
 *   - E-2001 描述符内文件长度与目录范围冲突（块全部完好，仅该条目失败）；
 *   - E-BIG-BAD（256 MiB）末尾 trailer 的条目长度记录被篡改，
 *     直到流式读完整个条目到末尾才发现冲突；E-BIG-OK 与其接缝块相邻共享。
 *
 * 数据图案使用 32 KiB 确定性随机瓦片重复，压缩后备份体积极小，
 * 但每个块解压后仍是完整的 ≤4 MiB 字节流，内存行为与不可压缩数据一致。
 */

import {
  mkdirSync,
  rmSync,
  writeFileSync,
  openSync,
  writeSync,
  readSync,
  readFileSync,
  closeSync,
  ftruncateSync,
  existsSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { buildFrameHeader, MAX_BLOCK_UNCOMPRESSED } from './format';
import { buildEntryBytes, buildEntryPrefix, buildEntryTrailer, computeEntryLength } from './entry-codec';

const ROOT = resolve(__dirname, '..', '..');
const FIXTURES_DIR = join(ROOT, 'fixtures');
const ORIG_DIR = join(FIXTURES_DIR, 'originals');
const LIBRARY_DIR = join(FIXTURES_DIR, 'library');
const VOLUME_REL_DIR = 'volumes';
const VOLUME_MAX_BYTES = 256 * 1024; // 分卷切分上限：制造跨卷块
const SMALL_BLOCK = 32 * 1024; // 小场景块大小（远低于 4 MiB 上限）
const BIG_SCAN_SIZE = 256 * 1024 * 1024; // 每个大条目扫描件 256 MiB
const READY_MARKER = join(FIXTURES_DIR, '.ready.json');

interface OrigFile {
  name: string;
  path: string;
  size: number;
  sha256: string;
}
interface ScenarioEntry {
  id: string;
  title: string;
  role: 'ok' | 'length-conflict-head' | 'length-conflict-tail' | 'checksum-shared' | 'truncated-shared';
  scanSeed: number;
  scanSize: number;
  calibPatches: number;
  /** 描述符文件长度伪造增量（E-2001）。 */
  descriptorLengthDelta?: number;
  /** trailer 记载长度伪造增量（E-BIG-BAD）。 */
  trailerLengthDelta?: number;
}

const SCENARIOS: ScenarioEntry[] = [
  { id: 'E-BIG-OK', title: '大型馆藏扫描件（完好，256 MiB）', role: 'ok', scanSeed: 0x4242_0001, scanSize: BIG_SCAN_SIZE, calibPatches: 96 },
  { id: 'E-BIG-BAD', title: '大型馆藏扫描件（末尾长度记录损坏，256 MiB）', role: 'length-conflict-tail', scanSeed: 0x4242_0002, scanSize: BIG_SCAN_SIZE, calibPatches: 96, trailerLengthDelta: 1024 },
  { id: 'E-1001', title: '青花缠枝莲纹盘·原始扫描', role: 'ok', scanSeed: 0x1001, scanSize: 80_000, calibPatches: 24 },
  { id: 'E-1002', title: '青花缠枝莲纹盘·校色复核（相邻共享块）', role: 'ok', scanSeed: 0x1002, scanSize: 50_000, calibPatches: 16 },
  { id: 'E-2001', title: '釉里红玉壶春瓶（内部文件长度与目录冲突）', role: 'length-conflict-head', scanSeed: 0x2001, scanSize: 40_000, calibPatches: 12, descriptorLengthDelta: 64 },
  { id: 'E-2002', title: '釉里红玉壶春瓶·校色记录（与 E-2001 共享块但完好）', role: 'ok', scanSeed: 0x2002, scanSize: 30_000, calibPatches: 12 },
  { id: 'E-3001', title: '斗彩鸡缸杯·扫描（依赖校验失败块）', role: 'checksum-shared', scanSeed: 0x3001, scanSize: 40_000, calibPatches: 18 },
  { id: 'E-3002', title: '斗彩鸡缸杯·校色（与 E-3001 共用坏块）', role: 'checksum-shared', scanSeed: 0x3002, scanSize: 50_000, calibPatches: 18 },
  // E-4001 取 ~2 个 32KiB 块多一点，使 E-4001/E-4002 接缝落在最后一个
  // （flush 产生的部分）块内——该末帧随后被截半， thus 两个条目都依赖截断块。
  { id: 'E-4001', title: '粉彩瓷板画·扫描（依赖被截断块）', role: 'truncated-shared', scanSeed: 0x4001, scanSize: 66_000, calibPatches: 20 },
  { id: 'E-4002', title: '粉彩瓷板画·校色（与 E-4001 共用截断块）', role: 'truncated-shared', scanSeed: 0x4002, scanSize: 20_000, calibPatches: 10 },
];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 生成 4 KiB 确定性随机瓦片并在扫描件中周期重复。
 * 周期取 4096（远小于 deflate 32 KiB 窗口，重复可被高效回溯匹配；
 * 若取恰好 32768 的周期，zlib 匹配距离顶到窗口上限反而几乎不压缩）。
 * 压缩后备份体积极小，但每个块解压后仍是完整的 ≤4 MiB 字节流，
 * 服务端的有界内存行为与不可压缩数据完全一致。
 */
function makeTile(seed: number): Buffer {
  const tile = Buffer.alloc(4 * 1024);
  const rnd = mulberry32(seed);
  for (let i = 0; i < tile.length; i++) tile[i] = rnd() * 256;
  return tile;
}

/** 生成可读的校色记录 JSON（确定性）。 */
function makeCalibrationJson(e: ScenarioEntry): Buffer {
  const rnd = mulberry32(e.scanSeed ^ 0xc010);
  const patches = [];
  const names = ['A', 'B', 'C', 'D', 'E', 'F'];
  for (let i = 0; i < e.calibPatches; i++) {
    const group = names[i % names.length];
    const row = Math.floor(i / names.length) + 1;
    patches.push({
      patch: `${group}${row}`,
      Lab: [Number((20 + rnd() * 70).toFixed(2)), Number((-40 + rnd() * 80).toFixed(2)), Number((-40 + rnd() * 90).toFixed(2))],
      measuredAt: `2026-11-${String((i % 28) + 1).padStart(2, '0')}T10:${String(i % 60).padStart(2, '0')}:00+08:00`,
      deltaE2000: Number((0.15 + rnd() * 1.8).toFixed(3)),
      pass: true,
    });
  }
  const record = {
    recordId: `CAL-${e.id}`,
    entryId: e.id,
    title: e.title,
    instrument: 'X-Rite i1Pro 3 Plus',
    illuminant: 'D65',
    observer: 'CIE 1931 2°',
    target: 'ColorChecker SG / 馆藏色卡',
    calibrationDate: '2026-11-02',
    operator: '馆藏修复室',
    software: 'RV-ColorMatch 1.4',
    patches,
    notes: '扫描件与本校色记录成对封存；如块校验失败请停止提取并移交备份管理员。',
  };
  return Buffer.from(JSON.stringify(record, null, 2) + '\n', 'utf8');
}

/** 把确定性瓦片重复写入 size 字节到 fd，同时返回 SHA-256。 */
function writeScanFile(absPath: string, size: number, seed: number): string {
  mkdirSync(join(absPath, '..'), { recursive: true });
  const fd = openSync(absPath, 'w');
  const tile = makeTile(seed);
  const chunk = Buffer.alloc(1 << 20);
  const hash = createHash('sha256');
  let pos = 0;
  try {
    while (pos < size) {
      const n = Math.min(chunk.length, size - pos);
      // 以文件绝对坐标对齐瓦片周期，保证内容是 tile 的精确周期重复。
      let filled = 0;
      while (filled < n) {
        const tileOffset = (pos + filled) % tile.length;
        const copyLen = Math.min(tile.length - tileOffset, n - filled);
        tile.copy(chunk, filled, tileOffset, tileOffset + copyLen);
        filled += copyLen;
      }
      hash.update(chunk.subarray(0, n));
      writeSync(fd, chunk, 0, n, pos);
      pos += n;
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

class VolumeSink {
  readonly volumes: Array<{ rel: string; abs: string; fd: number; size: number }> = [];
  private current!: (typeof this.volumes)[number];

  constructor(private readonly libraryDir: string) {
    mkdirSync(join(libraryDir, VOLUME_REL_DIR), { recursive: true });
    this.roll();
  }

  private roll(): void {
    const idx = this.volumes.length;
    const rel = `${VOLUME_REL_DIR}/vol-${String(idx).padStart(4, '0')}.bin`;
    const abs = join(this.libraryDir, rel);
    const fd = openSync(abs, 'w');
    this.current = { rel, abs, fd, size: 0 };
    this.volumes.push(this.current);
  }

  /** 写入一帧字节；超过卷上限时在任意字节边界切到下一卷（块可跨卷）。 */
  write(buf: Buffer): void {
    let off = 0;
    while (off < buf.length) {
      const space = VOLUME_MAX_BYTES - this.current.size;
      const n = Math.min(buf.length - off, space);
      writeSync(this.current.fd, buf, off, n, this.current.size);
      this.current.size += n;
      off += n;
      if (this.current.size >= VOLUME_MAX_BYTES) this.roll();
    }
  }

  /** 强制下一次写入进入一个新卷（用于让截断目标帧独占末卷）。 */
  rollToNewVolume(): void {
    if (this.current.size > 0) this.roll();
  }

  truncateLast(removeBytes: number): void {
    const v = this.volumes[this.volumes.length - 1];
    ftruncateSync(v.fd, Math.max(0, v.size - removeBytes));
    v.size = Math.max(0, v.size - removeBytes);
  }

  close(): void {
    for (const v of this.volumes) closeSync(v.fd);
  }
}

interface SealerOptions {
  blockSize: number;
  baseLogical: number;
  /** 对“本地块起始偏移”返回 true 时，写入校验和错误的帧（结构仍完好）。 */
  corruptBlockLocalStart?: (localStart: number) => boolean;
}

class Sealer {
  private carry: Buffer = Buffer.alloc(0);
  private emitted = 0;
  lastFrameTotal = 0;
  blockCount = 0;

  constructor(private readonly sink: VolumeSink, private readonly opts: SealerOptions) {}

  push(chunk: Buffer): void {
    let data = this.carry.length ? Buffer.concat([this.carry, chunk]) : chunk;
    let pos = 0;
    while (data.length - pos >= this.opts.blockSize) {
      this.emit(data.subarray(pos, pos + this.opts.blockSize));
      pos += this.opts.blockSize;
    }
    // 复制残余，避免持有调用方可能复用的缓冲区视图。
    this.carry = Buffer.from(data.subarray(pos));
  }

  flush(): void {
    if (this.carry.length > 0) {
      this.emit(this.carry);
      this.carry = Buffer.alloc(0);
    }
  }

  private emit(chunk: Buffer): void {
    const localStart = this.emitted;
    const comp = deflateRawSync(chunk, { level: 1 });
    const realHash = createHash('sha256').update(chunk).digest();
    const corrupt = this.opts.corruptBlockLocalStart?.(localStart) ?? false;
    const storedHash = corrupt
      ? createHash('sha256').update(Buffer.from('RV-AUTHORIZED-FAULT-INJECTION', 'utf8')).digest()
      : realHash;
    const header = buildFrameHeader({
      uncompressedLength: chunk.length,
      compressedLength: comp.length,
      sha256: storedHash,
    });
    const frame = Buffer.concat([header, comp]);
    this.sink.write(frame);
    this.lastFrameTotal = frame.length;
    this.blockCount += 1;
    this.emitted += chunk.length;
  }
}

function main(): void {
  console.log('[fixtures] 清理并重建夹具目录…');
  rmSync(FIXTURES_DIR, { recursive: true, force: true });
  mkdirSync(ORIG_DIR, { recursive: true });
  mkdirSync(LIBRARY_DIR, { recursive: true });

  // 1) 生成全部原始文件与清单。
  const manifestEntries: Record<string, { title: string; role: string; files: OrigFile[] }> = {};
  const origData: Record<string, { scan: Buffer | null; scanPath: string; scanSize: number; scanSha: string; calib: Buffer; calibSize: number; calibSha: string }> = {};

  for (const e of SCENARIOS) {
    const dir = join(ORIG_DIR, e.id);
    mkdirSync(dir, { recursive: true });
    const scanPath = join(dir, 'scan.tif');
    const scanSha = writeScanFile(scanPath, e.scanSize, e.scanSeed);
    const calib = makeCalibrationJson(e);
    const calibPath = join(dir, 'calibration.json');
    writeFileSync(calibPath, calib);
    const calibSha = createHash('sha256').update(calib).digest('hex');
    const files: OrigFile[] = [
      { name: 'scan.tif', path: `fixtures/originals/${e.id}/scan.tif`, size: e.scanSize, sha256: scanSha },
      { name: 'calibration.json', path: `fixtures/originals/${e.id}/calibration.json`, size: calib.length, sha256: calibSha },
    ];
    manifestEntries[e.id] = { title: e.title, role: e.role, files };
    origData[e.id] = { scan: null, scanPath, scanSize: e.scanSize, scanSha, calib, calibSize: calib.length, calibSha };
    console.log(`[fixtures] 原件 ${e.id} scan=${(e.scanSize / 1048576).toFixed(0)} MiB sha=${scanSha.slice(0, 12)}… calib=${calib.length}B`);
  }

  // 2) 构建备份集。
  const sink = new VolumeSink(LIBRARY_DIR);
  const catalogEntries: Array<{ id: string; title: string; range: { offset: number; length: number } }> = [];
  let logicalPos = 0;

  // 2a) 两个 256 MiB 大条目共用 4 MiB 块网格、连续分块（接缝块共享）。
  const bigSealer = new Sealer(sink, { blockSize: MAX_BLOCK_UNCOMPRESSED, baseLogical: logicalPos });
  for (const id of ['E-BIG-OK', 'E-BIG-BAD']) {
    const e = SCENARIOS.find((s) => s.id === id)!;
    const o = origData[id];
    const entryStart = logicalPos;
    const fileMeta = [
      { name: 'scan.tif', length: o.scanSize, sha256: Buffer.from(o.scanSha, 'hex') },
      { name: 'calibration.json', length: o.calibSize, sha256: Buffer.from(o.calibSha, 'hex') },
    ];
    const prefixInfo = buildEntryPrefix({ entryId: e.id, files: fileMeta });
    bigSealer.push(prefixInfo.prefix);
    logicalPos += prefixInfo.prefix.length;

    const fd = openSync(o.scanPath, 'r');
    const buf = Buffer.alloc(1 << 20);
    let remaining = o.scanSize;
    let filePos = 0;
    try {
      while (remaining > 0) {
        const n = Math.min(buf.length, remaining);
        const rd = readSync(fd, buf, 0, n, filePos);
        if (rd !== n) throw new Error(`读取原件不完整: ${o.scanPath} want ${n} got ${rd}`);
        bigSealer.push(Buffer.from(buf.subarray(0, n)));
        logicalPos += n;
        filePos += n;
        remaining -= n;
      }
    } finally {
      closeSync(fd);
    }

    bigSealer.push(o.calib);
    logicalPos += o.calib.length;

    const actualLength = prefixInfo.prefix.length + o.scanSize + o.calib.length + 24; // ENTRY_TRAILER_SIZE
    const trailer = buildEntryTrailer(
      {
        entryId: e.id,
        files: fileMeta,
        trailerRecordedEntryLength: e.trailerLengthDelta ? actualLength + e.trailerLengthDelta : undefined,
      },
      actualLength,
    );
    bigSealer.push(trailer);
    logicalPos += trailer.length;
    catalogEntries.push({ id: e.id, title: e.title, range: { offset: entryStart, length: actualLength } });
    console.log(`[fixtures] 大条目 ${e.id} 入卷 range=[${entryStart}, +${actualLength}]`);
  }
  bigSealer.flush();

  // 2b) 小而完好/长度冲突场景，32 KiB 连续分块，相邻条目天然共享块。
  const smallSealer = new Sealer(sink, { blockSize: SMALL_BLOCK, baseLogical: logicalPos });
  for (const id of ['E-1001', 'E-1002', 'E-2001', 'E-2002']) {
    const e = SCENARIOS.find((s) => s.id === id)!;
    const o = origData[id];
    const scanBuf = readFileSync(o.scanPath);
    const fileData = [scanBuf, o.calib];
    const fileMeta = [
      { name: 'scan.tif', length: o.scanSize, sha256: Buffer.from(o.scanSha, 'hex') },
      { name: 'calibration.json', length: o.calibSize, sha256: Buffer.from(o.calibSha, 'hex') },
    ];
    const built = buildEntryBytes({
      entryId: e.id,
      files: fileMeta,
      fileData,
      descriptorLengthOverride: e.descriptorLengthDelta ? { 0: o.scanSize + e.descriptorLengthDelta } : undefined,
    });
    const start = logicalPos;
    smallSealer.push(built.bytes!);
    logicalPos += built.bytes!.length;
    catalogEntries.push({ id: e.id, title: e.title, range: { offset: start, length: built.bytes!.length } });
    console.log(`[fixtures] 小条目 ${e.id} range=[${start}, +${built.bytes!.length}]`);
  }
  smallSealer.flush();

  // 2c) E-3001/E-3002：构造一个横跨两条目接缝的“校验和错误”块。
  const e3001 = SCENARIOS.find((s) => s.id === 'E-3001')!;
  const o3001 = origData['E-3001'];
  const l3001 = computeEntryLength(e3001.id, [
    { name: 'scan.tif', length: o3001.scanSize },
    { name: 'calibration.json', length: o3001.calibSize },
  ]);
  const seamBlockLocalStart = Math.floor(l3001 / SMALL_BLOCK) * SMALL_BLOCK;
  const checksumSealer = new Sealer(sink, {
    blockSize: SMALL_BLOCK,
    baseLogical: logicalPos,
    corruptBlockLocalStart: (localStart) => localStart === seamBlockLocalStart,
  });
  for (const id of ['E-3001', 'E-3002']) {
    const e = SCENARIOS.find((s) => s.id === id)!;
    const o = origData[id];
    const scanBuf = readFileSync(o.scanPath);
    const built = buildEntryBytes({
      entryId: e.id,
      files: [
        { name: 'scan.tif', length: o.scanSize, sha256: Buffer.from(o.scanSha, 'hex') },
        { name: 'calibration.json', length: o.calibSize, sha256: Buffer.from(o.calibSha, 'hex') },
      ],
      fileData: [scanBuf, o.calib],
    });
    const start = logicalPos;
    checksumSealer.push(built.bytes!);
    logicalPos += built.bytes!.length;
    catalogEntries.push({ id: e.id, title: e.title, range: { offset: start, length: built.bytes!.length } });
    console.log(`[fixtures] 校验和场景 ${e.id} range=[${start}, +${built.bytes!.length}]`);
  }
  checksumSealer.flush();
  console.log(`[fixtures] 注入坏校验块的本地偏移=${seamBlockLocalStart}（E-3001 长 ${l3001}）`);

  // 2d) E-4001/E-4002：新卷中写入，最后一个（部分）帧随后被截去一半 → 块截断。
  sink.rollToNewVolume();
  const truncSealer = new Sealer(sink, { blockSize: SMALL_BLOCK, baseLogical: logicalPos });
  for (const id of ['E-4001', 'E-4002']) {
    const e = SCENARIOS.find((s) => s.id === id)!;
    const o = origData[id];
    const scanBuf = readFileSync(o.scanPath);
    const built = buildEntryBytes({
      entryId: e.id,
      files: [
        { name: 'scan.tif', length: o.scanSize, sha256: Buffer.from(o.scanSha, 'hex') },
        { name: 'calibration.json', length: o.calibSize, sha256: Buffer.from(o.calibSha, 'hex') },
      ],
      fileData: [scanBuf, o.calib],
    });
    const start = logicalPos;
    truncSealer.push(built.bytes!);
    logicalPos += built.bytes!.length;
    catalogEntries.push({ id: e.id, title: e.title, range: { offset: start, length: built.bytes!.length } });
    console.log(`[fixtures] 截断场景 ${e.id} range=[${start}, +${built.bytes!.length}]`);
  }
  truncSealer.flush();
  const lastFrameTotal = truncSealer.lastFrameTotal;
  const cut = Math.max(1, Math.floor(lastFrameTotal / 2));
  sink.truncateLast(cut);
  console.log(`[fixtures] 末帧总长 ${lastFrameTotal}B，截断末卷 ${cut}B`);
  sink.close();

  // 3) 写 catalog.json 与清单/标记。
  const catalog = {
    format: 'rv-catalog/1',
    formatVersion: 1,
    backupId: 'library-fixture-2026-12',
    generatedBy: 'src/make-fixtures.ts',
    maxBlockUncompressed: MAX_BLOCK_UNCOMPRESSED,
    volumeMaxBytes: VOLUME_MAX_BYTES,
    volumes: sink.volumes.map((v) => v.rel),
    entries: catalogEntries,
  };
  writeFileSync(join(LIBRARY_DIR, 'catalog.json'), JSON.stringify(catalog, null, 2) + '\n');
  writeFileSync(
    join(FIXTURES_DIR, 'originals-manifest.json'),
    JSON.stringify(
      {
        format: 'rv-original-manifest/1',
        bigScanSize: BIG_SCAN_SIZE,
        smallBlock: SMALL_BLOCK,
        entries: manifestEntries,
      },
      null,
      2,
    ) + '\n',
  );
  writeFileSync(READY_MARKER, JSON.stringify({ generator: 'make-fixtures', version: 1, bigScanSize: BIG_SCAN_SIZE, at: new Date().toISOString() }, null, 2) + '\n');

  const bigMiB = (SCENARIOS.reduce((s, e) => s + e.scanSize, 0) / 1048576).toFixed(0);
  console.log(`[fixtures] 完成：${catalogEntries.length} 条目，${sink.volumes.length} 卷，逻辑流 ${logicalPos} 字节，原件扫描合计约 ${bigMiB} MiB`);
  if (!existsSync(READY_MARKER)) throw new Error('marker write failed');
}

main();
