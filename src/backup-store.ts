/**
 * BackupStore：打开一个 RV-BAK/1 备份集。
 *
 * - 读取 catalog.json（条目目录，视为完好）。
 * - 打开 catalog.volumes[] 列出的分卷文件；卷按顺序拼接成块帧字节流。
 * - 启动时顺序扫描全部块帧头，建立 BlockIndexEntry 索引（只解析帧头、
 *   按 compressedLength 跳过载荷，不读入/解压块内容，内存占用与块数无关）。
 * - readBlock() 按物理偏移跨卷读取完整帧，校验截断/魔数/解压长度/SHA-256。
 * - entryChunks() 把一个目录区间覆盖到的块解压结果裁剪成条目逻辑字节块流，
 *   任意时刻最多持有一个解压块（≤ 4 MiB）。
 */

import { openSync, fstatSync, readSync, closeSync, existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import {
  Catalog,
  BlockIndexEntry,
  BlockError,
  FRAME_HEADER_SIZE,
  MAX_BLOCK_UNCOMPRESSED,
  parseFrameHeader,
} from './format';

interface VolumeFile {
  rel: string;
  abs: string;
  fd: number;
  size: number;
  /** 该卷在拼接帧流中的起始物理偏移。 */
  physStart: number;
}

export class BackupStore {
  readonly root: string;
  readonly catalog: Catalog;
  readonly volumes: VolumeFile[] = [];
  readonly blocks: BlockIndexEntry[] = [];
  /** 扫描到的截断尾块（若有），仍保留在 blocks 中并标记 truncated。 */
  private physicalTotal = 0;

  private constructor(root: string, catalog: Catalog) {
    this.root = root;
    this.catalog = catalog;
  }

  static open(rootArg: string): BackupStore {
    const root = resolve(rootArg);
    const catalogPath = join(root, 'catalog.json');
    if (!existsSync(catalogPath)) {
      throw new Error(`找不到条目目录 ${catalogPath}`);
    }
    const catalog = JSON.parse(readFileSync(catalogPath, 'utf8')) as Catalog;
    if (catalog.format !== 'rv-catalog/1') {
      throw new Error(`不支持的目录格式: ${catalog.format}`);
    }
    if (!Array.isArray(catalog.volumes) || catalog.volumes.length === 0) {
      throw new Error('catalog.json 缺少 volumes 列表');
    }

    const store = new BackupStore(root, catalog);
    let phys = 0;
    for (const rel of catalog.volumes) {
      const abs = join(root, rel);
      if (!existsSync(abs)) throw new Error(`分卷文件不存在: ${rel}`);
      const fd = openSync(abs, 'r');
      const size = fstatSync(fd).size;
      store.volumes.push({ rel, abs, fd, size, physStart: phys });
      phys += size;
    }
    store.physicalTotal = phys;
    store.scanIndex();
    return store;
  }

  close(): void {
    for (const v of this.volumes) {
      try {
        closeSync(v.fd);
      } catch {
        /* ignore */
      }
    }
  }

  get totalPhysicalBytes(): number {
    return this.physicalTotal;
  }

  get maxBlockUncompressed(): number {
    return this.catalog.maxBlockUncompressed || MAX_BLOCK_UNCOMPRESSED;
  }

  /** 从拼接帧流的全局偏移读取恰好 len 字节，可跨卷；短读即截断。 */
  private readPhysicalAt(offset: number, len: number): Buffer {
    const out = Buffer.allocUnsafe(len);
    let written = 0;
    let pos = offset;
    while (written < len) {
      const v = this.volumeAt(pos);
      const within = pos - v.physStart;
      const avail = v.size - within;
      if (avail <= 0) {
        throw new BlockError('BLOCK_TRUNCATED', `帧流偏移 ${pos} 超出卷 ${v.rel} 末尾`, undefined, offset, {
          offset,
          requested: len,
        });
      }
      const n = Math.min(len - written, avail);
      const bytes = readSync(v.fd, out, written, n, within);
      if (bytes === 0) {
        throw new BlockError('BLOCK_TRUNCATED', `卷 ${v.rel} 在偏移 ${within} 处意外 EOF`, undefined, offset);
      }
      written += bytes;
      pos += bytes;
    }
    return out;
  }

  private volumeAt(globalOffset: number): VolumeFile {
    // 线性查找卷数很少（夹具约数十个）；用二分更稳妥。
    let lo = 0;
    let hi = this.volumes.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.volumes[mid].physStart <= globalOffset) lo = mid;
      else hi = mid - 1;
    }
    return this.volumes[lo];
  }

  /** 判断物理区间 [start, start+len) 是否跨越卷边界。 */
  private crossesVolume(start: number, len: number): boolean {
    const end = start + len;
    const v0 = this.volumeAt(start);
    const v1 = this.volumeAt(Math.max(start, end - 1));
    return v0 !== v1;
  }

  /** 顺序扫描帧头建立索引；遇到截断尾块时记录并停止（其后不应有帧）。 */
  private scanIndex(): void {
    let pos = 0;
    let logical = 0;
    let ordinal = 0;
    while (pos < this.physicalTotal) {
      const headerStart = pos;
      let headerBuf: Buffer;
      try {
        headerBuf = this.readPhysicalAt(pos, FRAME_HEADER_SIZE);
      } catch {
        // 连帧头都读不全：记录截断块后结束扫描。
        this.blocks.push({
          ordinal,
          frameOffset: headerStart,
          frameLength: this.physicalTotal - headerStart,
          header: null,
          logicalOffset: logical,
          logicalLength: 0,
          truncated: true,
          crossesVolume: this.crossesVolume(headerStart, this.physicalTotal - headerStart),
          volumeIndex: this.volumes.indexOf(this.volumeAt(headerStart)),
        });
        return;
      }

      let header;
      try {
        header = parseFrameHeader(headerBuf, { blockOrdinal: ordinal, frameOffset: headerStart });
      } catch (e) {
        // 魔数/版本非法：帧流错位属于备份结构致命问题，直接暴露。
        throw e;
      }

      const frameLength = FRAME_HEADER_SIZE + header.compressedLength;
      const frameEnd = headerStart + frameLength;
      const crosses = this.crossesVolume(headerStart, frameLength);
      const volumeIndex = this.volumes.indexOf(this.volumeAt(headerStart));

      if (frameEnd > this.physicalTotal) {
        // 帧声明的载荷超出实际卷字节 —— 块被截断。
        this.blocks.push({
          ordinal,
          frameOffset: headerStart,
          frameLength,
          header,
          logicalOffset: logical,
          logicalLength: header.uncompressedLength,
          truncated: true,
          crossesVolume: crosses,
          volumeIndex,
        });
        return;
      }

      this.blocks.push({
        ordinal,
        frameOffset: headerStart,
        frameLength,
        header,
        logicalOffset: logical,
        logicalLength: header.uncompressedLength,
        truncated: false,
        crossesVolume: crosses,
        volumeIndex,
      });
      pos = frameEnd;
      logical += header.uncompressedLength;
      ordinal += 1;
    }
  }

  /** 返回与目录区间 [offset, offset+length) 相交的全部块（含完整块校验范围）。 */
  blocksForRange(offset: number, length: number): BlockIndexEntry[] {
    const end = offset + length;
    const hit: BlockIndexEntry[] = [];
    for (const b of this.blocks) {
      const bEnd = b.logicalOffset + b.logicalLength;
      if (b.logicalOffset < end && bEnd > offset) hit.push(b);
    }
    if (hit.length === 0) {
      throw new BlockError('BLOCK_FRAME_INVALID', `目录区间 [${offset}, ${end}) 没有命中任何块索引`, undefined, undefined, {
        offset,
        length,
      });
    }
    return hit;
  }

  /**
   * 读取并完整校验一个块，返回解压后的逻辑字节（长度 ≤ 4 MiB）。
   * 任何截断/解码失败/校验和不符都抛 BlockError；调用方据此让所有依赖条目失败。
   */
  readBlock(b: BlockIndexEntry): Buffer {
    if (b.truncated || !b.header) {
      throw new BlockError(
        'BLOCK_TRUNCATED',
        `块 #${b.ordinal}（物理偏移 ${b.frameOffset}）被截断，无法读取完整帧`,
        b.ordinal,
        b.frameOffset,
      );
    }
    const h = b.header;
    let frame: Buffer;
    try {
      frame = this.readPhysicalAt(b.frameOffset, b.frameLength);
    } catch (e) {
      if (e instanceof BlockError) {
        throw new BlockError('BLOCK_TRUNCATED', `块 #${b.ordinal} 读取失败：${e.message}`, b.ordinal, b.frameOffset);
      }
      throw new BlockError('BLOCK_READ_FAILED', `块 #${b.ordinal} 物理读取失败: ${(e as Error).message}`, b.ordinal, b.frameOffset);
    }

    const payload = frame.subarray(FRAME_HEADER_SIZE, FRAME_HEADER_SIZE + h.compressedLength);
    let plain: Buffer;
    try {
      if ((h.flags & 0x01) !== 0x01) {
        throw new Error(`未知压缩标志 flags=${h.flags}`);
      }
      plain = inflateRawSync(payload, { maxOutputLength: MAX_BLOCK_UNCOMPRESSED + 1 });
    } catch (e) {
      throw new BlockError(
        'BLOCK_DECODE_FAILED',
        `块 #${b.ordinal}（偏移 ${b.frameOffset}）解压失败：${(e as Error).message}`,
        b.ordinal,
        b.frameOffset,
      );
    }

    if (plain.length !== h.uncompressedLength) {
      throw new BlockError(
        'BLOCK_DECODE_FAILED',
        `块 #${b.ordinal} 解压长度不符：帧头记载 ${h.uncompressedLength}，实际 ${plain.length}`,
        b.ordinal,
        b.frameOffset,
      );
    }
    if (plain.length > this.maxBlockUncompressed) {
      throw new BlockError('BLOCK_FRAME_INVALID', `块 #${b.ordinal} 解压长度超过上限`, b.ordinal, b.frameOffset);
    }

    const digest = createHash('sha256').update(plain).digest();
    if (!digest.equals(h.sha256)) {
      throw new BlockError(
        'BLOCK_CHECKSUM',
        `块 #${b.ordinal}（偏移 ${b.frameOffset}）完整性校验失败：SHA-256 不匹配`,
        b.ordinal,
        b.frameOffset,
        { expected: h.sha256.toString('hex'), actual: digest.toString('hex') },
      );
    }
    return plain;
  }

  /**
   * 条目逻辑字节块流：依次读取区间命中的每个块（整块校验），
   * 裁剪出属于 [range.offset, range.offset+length) 的部分后产出。
   * 每个产出 Buffer 是当前解压块的视图；调用方不得长期持有。
   */
  async *entryChunks(entry: { range: { offset: number; length: number } }): AsyncGenerator<Buffer> {
    const { offset, length } = entry.range;
    const end = offset + length;
    const blocks = this.blocksForRange(offset, length);
    for (const b of blocks) {
      const plain = this.readBlock(b); // 同步校验；异常以 BlockError 冒泡
      const blockStart = b.logicalOffset;
      const blockEnd = blockStart + b.logicalLength;
      const from = Math.max(offset, blockStart) - blockStart;
      const to = Math.min(end, blockEnd) - blockStart;
      if (to > from) {
        yield plain.subarray(from, to);
      }
    }
  }

  findEntry(id: string): Catalog['entries'][number] | undefined {
    return this.catalog.entries.find((e) => e.id === id);
  }

  /** 布局摘要（供 /api/debug/layout 与复验报告使用）。 */
  layoutSummary() {
    return {
      backupId: this.catalog.backupId,
      format: this.catalog.format,
      maxBlockUncompressed: this.maxBlockUncompressed,
      physicalTotalBytes: this.physicalTotal,
      volumes: this.volumes.map((v) => ({ rel: v.rel, size: v.size, physStart: v.physStart })),
      blockCount: this.blocks.length,
      crossVolumeBlockCount: this.blocks.filter((b) => b.crossesVolume && !b.truncated).length,
      truncatedBlockCount: this.blocks.filter((b) => b.truncated).length,
      blocks: this.blocks.map((b) => ({
        ordinal: b.ordinal,
        frameOffset: b.frameOffset,
        frameLength: b.frameLength,
        logicalOffset: b.logicalOffset,
        logicalLength: b.logicalLength,
        crossesVolume: b.crossesVolume,
        truncated: b.truncated,
      })),
    };
  }
}
