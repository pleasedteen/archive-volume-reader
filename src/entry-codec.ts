/**
 * RVENTRY1 条目容器编解码。
 *
 * 条目字节布局（长度严格等于 catalog 给出的 range.length）：
 *
 *   [0..8)   magic            "RVENTRY1"
 *   u8       idLength N
 *   N bytes  entryId (UTF-8)
 *   u16 LE   headerVersion = 1
 *   u8       fileCount = 2
 *
 *   对每个文件重复 fileCount 次（文件描述符，记载“条目内部的文件长度”）：
 *     u16 LE nameLength M
 *     M bytes name (UTF-8，原始文件名，如 scan.tif / calibration.json)
 *     u64 LE fileLength
 *     32 bytes sha256(文件载荷)
 *
 *   载荷区：file[0] 的 fileLength 字节，紧接 file[1] 的 fileLength 字节
 *
 *   Trailer（24 字节，位于条目最末尾，损坏通常在此才被发现）：
 *     8 bytes  trailerMagic "RVETRAIL"
 *     u64 LE   recordedFilesLength = Σ 描述符 fileLength
 *     u64 LE   recordedEntryLength = 条目总字节数（应等于 catalog range.length）
 *
 * 服务端在发送任何 HTTP 响应头之前会完整走一遍 validateEntry()，
 * 因此无论损坏在头部还是条目末尾，客户端都只会收到带条目编号的错误响应。
 */

import { createHash } from 'node:crypto';
import {
  ENTRY_MAGIC,
  ENTRY_HEADER_VERSION,
  ENTRY_TRAILER_SIZE,
  TRAILER_MAGIC,
  EntryError,
} from './format';

export interface FileDescriptor {
  name: string;
  length: number;
  sha256: Buffer;
}

export interface BuiltEntry {
  /** 完整条目字节（仅用于小型夹具；大型条目走流式构造）。 */
  bytes?: Buffer;
  header: Buffer;
  descriptors: Buffer;
  trailer: Buffer;
  payloadStart: number;
  totalLength: number;
  files: FileDescriptor[];
}

export interface BuildEntryInput {
  entryId: string;
  files: Array<{ name: string; length: number; sha256: Buffer }>;
  /** 覆盖 trailer 中记载的条目总长度（夹具用于构造末尾长度冲突）。 */
  trailerRecordedEntryLength?: number;
  /** 覆盖某个描述符记载的文件长度（夹具用于构造内部文件长度冲突）。 */
  descriptorLengthOverride?: Record<number, number>;
}

export function encodeU64LE(n: number): Buffer {
  // 所有夹具尺寸远小于 2^53；用 BigInt 安全写入 u64。
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n >>> 0) + BigInt(Math.floor(n / 0x1_0000_0000)) * 0x1_0000_0000n, 0);
  return b;
}

export function decodeU64LE(b: Buffer, offset = 0): number {
  const hi = Number(b.readBigUInt64LE(offset) >> 32n);
  const lo = b.readUInt32LE(offset);
  return hi * 0x1_0000_0000 + lo;
}

/** 计算条目固定结构开销（头 + 描述符 + trailer），不含文件载荷。 */
export function entryFramingLength(entryId: string, files: Array<{ name: string }>): number {
  let n = ENTRY_MAGIC.length + 1 + Buffer.byteLength(entryId, 'utf8') + 2 + 1;
  for (const f of files) {
    n += 2 + Buffer.byteLength(f.name, 'utf8') + 8 + 32;
  }
  n += ENTRY_TRAILER_SIZE;
  return n;
}

/** 计算一个条目按其文件长度应有的总字节数。 */
export function computeEntryLength(entryId: string, files: Array<{ name: string; length: number }>): number {
  return entryFramingLength(entryId, files) + files.reduce((s, f) => s + f.length, 0);
}

/** 构造条目的头部 + 描述符前缀（载荷之前的全部字节）。 */
export function buildEntryPrefix(input: BuildEntryInput): { prefix: Buffer; files: FileDescriptor[]; payloadStart: number } {
  const idBuf = Buffer.from(input.entryId, 'utf8');
  if (idBuf.length > 255) throw new Error('entryId 过长（u8 长度）');
  const parts: Buffer[] = [];
  parts.push(ENTRY_MAGIC);
  const idLen = Buffer.alloc(1);
  idLen.writeUInt8(idBuf.length, 0);
  parts.push(idLen, idBuf);
  const ver = Buffer.alloc(2);
  ver.writeUInt16LE(ENTRY_HEADER_VERSION, 0);
  parts.push(ver);
  const count = Buffer.alloc(1);
  count.writeUInt8(input.files.length, 0);
  parts.push(count);

  const files: FileDescriptor[] = [];
  input.files.forEach((f, i) => {
    const nameBuf = Buffer.from(f.name, 'utf8');
    if (nameBuf.length > 65535) throw new Error(`文件名过长: ${f.name}`);
    const nameLen = Buffer.alloc(2);
    nameLen.writeUInt16LE(nameBuf.length, 0);
    const lengthValue = input.descriptorLengthOverride?.[i] ?? f.length;
    parts.push(nameLen, nameBuf, encodeU64LE(lengthValue), f.sha256);
    files.push({ name: f.name, length: lengthValue, sha256: Buffer.from(f.sha256) });
  });

  const prefix = Buffer.concat(parts);
  return { prefix, files, payloadStart: prefix.length };
}

/** 构造条目末尾 trailer。 */
export function buildEntryTrailer(input: BuildEntryInput, actualEntryLength: number, declaredFilesLength?: number): Buffer {
  const filesLength =
    declaredFilesLength ?? input.files.reduce((s, f) => s + (input.descriptorLengthOverride?.[input.files.indexOf(f)] ?? f.length), 0);
  const recordedEntryLength = input.trailerRecordedEntryLength ?? actualEntryLength;
  return Buffer.concat([TRAILER_MAGIC, encodeU64LE(filesLength), encodeU64LE(recordedEntryLength)]);
}

/** 基于完整文件 Buffer 构造整个条目（小型夹具使用）。 */
export function buildEntryBytes(input: BuildEntryInput & { fileData: Buffer[] }): BuiltEntry {
  const { prefix, files, payloadStart } = buildEntryPrefix(input);
  const actualLength =
    prefix.length + input.fileData.reduce((s, d) => s + d.length, 0) + ENTRY_TRAILER_SIZE;
  const trailer = buildEntryTrailer(input, actualLength);
  const bytes = Buffer.concat([prefix, ...input.fileData, trailer]);
  return { bytes, header: prefix.subarray(0, payloadStart), descriptors: Buffer.alloc(0), trailer, payloadStart, totalLength: bytes.length, files };
}

/**
 * 把“条目逻辑字节块”异步流包装成精确读取器。
 * 底层块已经按 catalog 区间裁剪，因此读到 EOF 即意味着条目结构超出目录范围。
 */
export class EntryByteReader {
  private carry: Buffer = Buffer.alloc(0);
  private consumed = 0;

  constructor(private readonly source: AsyncIterable<Buffer>) {}

  /** 已从条目区间消费的字节数。 */
  get position(): number {
    return this.consumed;
  }

  /** 精确读取 n 字节；源提前结束时抛 ENTRY_LENGTH_CONFLICT。 */
  async readExact(n: number, entryId: string, what: string): Promise<Buffer> {
    if (n <= 0) return Buffer.alloc(0);
    const out: Buffer[] = [];
    let got = 0;
    while (got < n) {
      if (this.carry.length === 0) {
        const next = await this.source[Symbol.asyncIterator]().next();
        if (next.done) {
          throw new EntryError(
            'ENTRY_LENGTH_CONFLICT',
            `条目 ${entryId} 在读取${what}时超出目录范围（内部长度记录与目录区间冲突或条目被截断）`,
            entryId,
            { needed: n, got, position: this.consumed },
          );
        }
        this.carry = next.value;
      }
      const take = Math.min(n - got, this.carry.length);
      out.push(this.carry.subarray(0, take));
      this.carry = this.carry.subarray(take);
      got += take;
      this.consumed += take;
    }
    return out.length === 1 ? out[0] : Buffer.concat(out, n);
  }

  /**
   * 消费 length 字节载荷，逐块交给 sink（用于哈希/转发），不整段缓冲。
   * 返回实际消费字节数。
   */
  async consume(length: number, sink: (chunk: Buffer) => void, entryId: string, what: string): Promise<number> {
    let remaining = length;
    while (remaining > 0) {
      if (this.carry.length === 0) {
        const next = await this.source[Symbol.asyncIterator]().next();
        if (next.done) {
          throw new EntryError(
            'ENTRY_LENGTH_CONFLICT',
            `条目 ${entryId} 的${what}载荷超出目录范围：内部记载 ${length} 字节，区间内字节不足`,
            entryId,
            { declaredLength: length, consumed: this.consumed },
          );
        }
        this.carry = next.value;
      }
      const take = Math.min(remaining, this.carry.length);
      sink(this.carry.subarray(0, take));
      this.carry = this.carry.subarray(take);
      remaining -= take;
      this.consumed += take;
    }
    return length;
  }
}

export interface ValidatedEntry {
  entryId: string;
  files: FileDescriptor[];
  /** 载荷区在条目内的起始偏移（前缀长度）。 */
  payloadStart: number;
  catalogLength: number;
}

/**
 * 完整校验一个条目（第一遍）。成功后才允许发送 HTTP 响应。
 * 所有块读取/校验由 source 所在的 BackupStore 完成；这里只解析条目结构。
 */
export async function validateEntryContainer(
  entryId: string,
  catalogLength: number,
  source: AsyncIterable<Buffer>,
): Promise<ValidatedEntry> {
  const r = new EntryByteReader(source);

  const magic = await r.readExact(ENTRY_MAGIC.length, entryId, '条目魔数');
  if (!magic.equals(ENTRY_MAGIC)) {
    throw new EntryError('ENTRY_FORMAT_INVALID', `条目 ${entryId} 魔数不匹配，不是 RVENTRY1 容器`, entryId, {
      actual: magic.toString('latin1'),
    });
  }

  const idLenBuf = await r.readExact(1, entryId, '条目编号长度');
  const idLen = idLenBuf.readUInt8(0);
  if (idLen === 0) throw new EntryError('ENTRY_FORMAT_INVALID', `条目 ${entryId} 编号长度为 0`, entryId);
  const idBuf = await r.readExact(idLen, entryId, '条目编号');
  const internalId = idBuf.toString('utf8');
  if (internalId !== entryId) {
    throw new EntryError(
      'ENTRY_ID_MISMATCH',
      `目录请求编号 ${entryId}，但条目内部编号为 ${internalId}`,
      entryId,
      { internalId },
    );
  }

  const verBuf = await r.readExact(2, entryId, '条目版本');
  if (verBuf.readUInt16LE(0) !== ENTRY_HEADER_VERSION) {
    throw new EntryError('ENTRY_FORMAT_INVALID', `条目 ${entryId} 版本不受支持`, entryId);
  }
  const countBuf = await r.readExact(1, entryId, '文件数量');
  const fileCount = countBuf.readUInt8(0);
  if (fileCount !== 2) {
    throw new EntryError('ENTRY_FORMAT_INVALID', `条目 ${entryId} 应成对包含 2 个文件，实际 ${fileCount}`, entryId);
  }

  const files: FileDescriptor[] = [];
  for (let i = 0; i < fileCount; i++) {
    const nameLenBuf = await r.readExact(2, entryId, `第 ${i + 1} 个文件名长度`);
    const nameLen = nameLenBuf.readUInt16LE(0);
    if (nameLen === 0) throw new EntryError('ENTRY_FORMAT_INVALID', `条目 ${entryId} 第 ${i + 1} 个文件名为空`, entryId);
    const nameBuf = await r.readExact(nameLen, entryId, `第 ${i + 1} 个文件名`);
    const lenBuf = await r.readExact(8, entryId, `第 ${i + 1} 个文件长度记录`);
    const length = decodeU64LE(lenBuf, 0);
    const sha = await r.readExact(32, entryId, `第 ${i + 1} 个文件 SHA-256`);
    files.push({ name: nameBuf.toString('utf8'), length, sha256: Buffer.from(sha) });
  }

  const payloadStart = r.position;
  const declaredFilesLength = files.reduce((s, f) => s + f.length, 0);
  const computedEntryLength = payloadStart + declaredFilesLength + ENTRY_TRAILER_SIZE;

  // 核心规则①：条目内部记载的文件长度 + 结构开销 与目录给出的范围冲突 → 仅本条目失败。
  if (computedEntryLength !== catalogLength) {
    throw new EntryError(
      'ENTRY_LENGTH_CONFLICT',
      `条目 ${entryId} 内部文件长度记录与目录范围冲突：内部推算 ${computedEntryLength} 字节，目录范围 ${catalogLength} 字节`,
      entryId,
      {
        catalogLength,
        internalComputedLength: computedEntryLength,
        payloadStart,
        declaredFilesLength,
        files: files.map((f) => ({ name: f.name, length: f.length })),
      },
    );
  }

  // 逐文件流式哈希，核对载荷（块校验之外的条目级完整性）。
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const hash = createHash('sha256');
    await r.consume(f.length, (chunk) => hash.update(chunk), entryId, `文件 ${f.name}`);
    const actual = hash.digest();
    if (!actual.equals(f.sha256)) {
      throw new EntryError(
        'ENTRY_FILE_CHECKSUM',
        `条目 ${entryId} 内文件 ${f.name} 的 SHA-256 与条目记载不一致`,
        entryId,
        { file: f.name, expected: f.sha256.toString('hex'), actual: actual.toString('hex') },
      );
    }
  }

  // 末尾 trailer：即使损坏发生在条目最后一个字节，也在此处才暴露。
  const trailer = await r.readExact(ENTRY_TRAILER_SIZE, entryId, '条目末尾记录');
  const trailerMagic = trailer.subarray(0, 8);
  if (!trailerMagic.equals(TRAILER_MAGIC)) {
    throw new EntryError('ENTRY_FORMAT_INVALID', `条目 ${entryId} 末尾 trailer 魔数不匹配（条目尾部损坏）`, entryId);
  }
  const recordedFilesLength = decodeU64LE(trailer, 8);
  const recordedEntryLength = decodeU64LE(trailer, 16);
  if (recordedFilesLength !== declaredFilesLength) {
    throw new EntryError(
      'ENTRY_LENGTH_CONFLICT',
      `条目 ${entryId} 末尾记录的文件总长度 ${recordedFilesLength} 与描述符记载 ${declaredFilesLength} 不一致`,
      entryId,
      { recordedFilesLength, declaredFilesLength },
    );
  }
  if (recordedEntryLength !== catalogLength) {
    throw new EntryError(
      'ENTRY_LENGTH_CONFLICT',
      `条目 ${entryId} 末尾记载的条目长度 ${recordedEntryLength} 与目录范围 ${catalogLength} 冲突（损坏在条目末尾才被发现）`,
      entryId,
      { catalogLength, recordedEntryLength },
    );
  }

  return { entryId, files, payloadStart, catalogLength };
}

/**
 * 在已校验的条目逻辑流上，按已知偏移切出两个文件的载荷块流（第二遍交付用）。
 * 输入块可能在任意位置跨越“前缀/文件边界”，这里逐字节区间切分，
 * 每个产出块都是底层 4 MiB 解压块的视图，不复制、不整文件缓冲。
 * 输出 { index, data }；两个文件切完即止（忽略末尾 trailer）。
 */
export async function* pairFileChunks(
  source: AsyncIterable<Buffer>,
  payloadStart: number,
  lengths: [number, number],
): AsyncGenerator<{ index: 0 | 1; data: Buffer }> {
  let skip = payloadStart;
  let fileIndex = 0;
  let remaining = lengths[0];
  let phase: 'skip' | 'payload' = 'skip';

  for await (const chunk of source) {
    let off = 0;
    while (off < chunk.length) {
      if (phase === 'skip') {
        const take = Math.min(skip, chunk.length - off);
        off += take;
        skip -= take;
        if (skip === 0) phase = 'payload';
        continue;
      }
      const take = Math.min(remaining, chunk.length - off);
      yield { index: fileIndex as 0 | 1, data: chunk.subarray(off, off + take) };
      off += take;
      remaining -= take;
      if (remaining === 0) {
        fileIndex += 1;
        if (fileIndex >= lengths.length) return;
        remaining = lengths[fileIndex];
      }
    }
  }
}
