/**
 * RV-BAK/1 —— 馆藏修复分卷备份格式的常量与二进制帧编解码。
 *
 * 物理层：
 *   catalog.json 中列出的 volumes[] 按顺序拼接，构成一条“块帧字节流”。
 *   每个块帧（Block Frame）自描述、可跨卷边界；帧布局见 FRAME_HEADER_SIZE。
 *
 * 逻辑层：
 *   所有块帧的解压载荷按块序号首尾相接，构成一条“逻辑字节流”。
 *   catalog.json 的 entries[].range = { offset, length } 是条目在该逻辑流中的
 *   半开区间 [offset, offset + length)。条目可跨多个块，相邻条目可共用同一块。
 *
 * 条目层：
 *   每个目录区间内是一个 RVENTRY1 容器（见 entry-codec.ts），成对交付
 *   原始扫描件与校色记录两个文件。
 */

export const FORMAT_NAME = 'rv-backup';
export const FORMAT_VERSION = 1;

/** 单个块解压后的最大字节数（题目约束：每个块解压后最多 4 MiB）。 */
export const MAX_BLOCK_UNCOMPRESSED = 4 * 1024 * 1024; // 4 MiB

/** 块帧头固定 48 字节。 */
export const FRAME_MAGIC = Buffer.from([0x52, 0x56, 0x42, 0x31]); // "RVB1"
export const FRAME_HEADER_SIZE = 48;
export const FRAME_VERSION = 1;

/** 帧头字段偏移（小端）。 */
export const OFF_FRAME_MAGIC = 0; // 4
export const OFF_FRAME_VERSION = 4; // u8
export const OFF_FRAME_FLAGS = 5; // u8  bit0=1 表示载荷为 raw DEFLATE
export const OFF_FRAME_HEADER_LEN = 6; // u16 LE
export const OFF_FRAME_UNC_LEN = 8; // u32 LE
export const OFF_FRAME_COMP_LEN = 12; // u32 LE
export const OFF_FRAME_SHA256 = 16; // 32 字节，解压载荷的 SHA-256
export const FRAME_SHA_SIZE = 32;

export const FLAG_COMPRESSED_RAW_DEFLATE = 0x01;

/** 条目容器魔数与 trailer 魔数。 */
export const ENTRY_MAGIC = Buffer.from('RVENTRY1', 'ascii'); // 8
export const ENTRY_MAGIC_SIZE = 8;
export const ENTRY_HEADER_VERSION = 1;
export const TRAILER_MAGIC = Buffer.from('RVETRAIL', 'ascii'); // 8
export const TRAILER_MAGIC_SIZE = 8;
/** trailer = magic(8) + recordedFilesLength(u64) + recordedEntryLength(u64) = 24 */
export const ENTRY_TRAILER_SIZE = 24;

export type BlockErrorCode =
  | 'BLOCK_TRUNCATED'
  | 'BLOCK_FRAME_INVALID'
  | 'BLOCK_DECODE_FAILED'
  | 'BLOCK_CHECKSUM'
  | 'BLOCK_READ_FAILED';

export type EntryErrorCode =
  | 'ENTRY_NOT_FOUND'
  | 'ENTRY_FORMAT_INVALID'
  | 'ENTRY_ID_MISMATCH'
  | 'ENTRY_LENGTH_CONFLICT'
  | 'ENTRY_FILE_CHECKSUM';

export class BackupError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'BackupError';
  }
}

export class BlockError extends BackupError {
  constructor(
    code: BlockErrorCode,
    message: string,
    public readonly blockOrdinal?: number,
    public readonly frameOffset?: number,
    details: Record<string, unknown> = {},
  ) {
    super(code, message, { blockOrdinal, frameOffset, ...details });
    this.name = 'BlockError';
  }
}

export class EntryError extends BackupError {
  constructor(
    code: EntryErrorCode,
    message: string,
    public readonly entryId: string,
    details: Record<string, unknown> = {},
  ) {
    super(code, message, { entryId, ...details });
    this.name = 'EntryError';
  }
}

export interface FrameHeader {
  version: number;
  flags: number;
  headerLength: number;
  uncompressedLength: number;
  compressedLength: number;
  sha256: Buffer;
}

/** 构造 48 字节块帧头。 */
export function buildFrameHeader(opts: {
  uncompressedLength: number;
  compressedLength: number;
  sha256: Buffer;
  flags?: number;
}): Buffer {
  const { uncompressedLength, compressedLength, sha256 } = opts;
  if (uncompressedLength <= 0 || uncompressedLength > MAX_BLOCK_UNCOMPRESSED) {
    throw new Error(`非法的块解压长度: ${uncompressedLength}`);
  }
  if (sha256.length !== FRAME_SHA_SIZE) {
    throw new Error('块校验和必须是 32 字节 SHA-256');
  }
  const h = Buffer.alloc(FRAME_HEADER_SIZE);
  FRAME_MAGIC.copy(h, OFF_FRAME_MAGIC);
  h.writeUInt8(FRAME_VERSION, OFF_FRAME_VERSION);
  h.writeUInt8(opts.flags ?? FLAG_COMPRESSED_RAW_DEFLATE, OFF_FRAME_FLAGS);
  h.writeUInt16LE(FRAME_HEADER_SIZE, OFF_FRAME_HEADER_LEN);
  h.writeUInt32LE(uncompressedLength, OFF_FRAME_UNC_LEN);
  h.writeUInt32LE(compressedLength, OFF_FRAME_COMP_LEN);
  sha256.copy(h, OFF_FRAME_SHA256);
  return h;
}

/** 解析 48 字节块帧头；魔数/字段非法时抛 BLOCK_FRAME_INVALID。 */
export function parseFrameHeader(buf: Buffer, opts?: { blockOrdinal?: number; frameOffset?: number }): FrameHeader {
  if (buf.length < FRAME_HEADER_SIZE) {
    throw new BlockError(
      'BLOCK_TRUNCATED',
      `块帧头不完整：需要 ${FRAME_HEADER_SIZE} 字节，实际 ${buf.length}`,
      opts?.blockOrdinal,
      opts?.frameOffset,
    );
  }
  if (!buf.subarray(OFF_FRAME_MAGIC, OFF_FRAME_MAGIC + 4).equals(FRAME_MAGIC)) {
    throw new BlockError(
      'BLOCK_FRAME_INVALID',
      '块帧魔数不匹配（帧流错位或卷文件损坏）',
      opts?.blockOrdinal,
      opts?.frameOffset,
    );
  }
  const version = buf.readUInt8(OFF_FRAME_VERSION);
  const headerLength = buf.readUInt16LE(OFF_FRAME_HEADER_LEN);
  const uncompressedLength = buf.readUInt32LE(OFF_FRAME_UNC_LEN);
  const compressedLength = buf.readUInt32LE(OFF_FRAME_COMP_LEN);
  if (version !== FRAME_VERSION || headerLength !== FRAME_HEADER_SIZE) {
    throw new BlockError(
      'BLOCK_FRAME_INVALID',
      `不支持的块帧版本/头长度: version=${version}, headerLength=${headerLength}`,
      opts?.blockOrdinal,
      opts?.frameOffset,
    );
  }
  if (uncompressedLength <= 0 || uncompressedLength > MAX_BLOCK_UNCOMPRESSED) {
    throw new BlockError(
      'BLOCK_FRAME_INVALID',
      `块解压长度越界: ${uncompressedLength}（上限 ${MAX_BLOCK_UNCOMPRESSED}）`,
      opts?.blockOrdinal,
      opts?.frameOffset,
    );
  }
  return {
    version,
    flags: buf.readUInt8(OFF_FRAME_FLAGS),
    headerLength,
    uncompressedLength,
    compressedLength,
    sha256: Buffer.from(buf.subarray(OFF_FRAME_SHA256, OFF_FRAME_SHA256 + FRAME_SHA_SIZE)),
  };
}

/** 目录条目（catalog.json 中一条）。range 为逻辑流半开区间。 */
export interface CatalogEntry {
  id: string;
  title?: string;
  range: { offset: number; length: number };
}

export interface CatalogFileHint {
  name: string;
  size?: number;
}

export interface Catalog {
  format: string;
  formatVersion: number;
  backupId: string;
  maxBlockUncompressed: number;
  volumes: string[];
  entries: CatalogEntry[];
}

/** 进程内的块索引项。 */
export interface BlockIndexEntry {
  ordinal: number;
  /** 帧在“拼接帧流”中的起始物理偏移。 */
  frameOffset: number;
  /** 帧总字节数（头 + 压缩载荷）；截断块可能为按头推算的应有长度。 */
  frameLength: number;
  header: FrameHeader | null;
  /** 块解压载荷在逻辑流中的起始偏移。 */
  logicalOffset: number;
  /** 块解压载荷长度（截断块取帧头声明值）。 */
  logicalLength: number;
  /** 扫描索引时发现帧被截断（卷文件被截短）。 */
  truncated: boolean;
  /** 该帧跨越至少两个卷文件边界。 */
  crossesVolume: boolean;
  /** 帧起始所在卷下标。 */
  volumeIndex: number;
}

export function mib(n: number): string {
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}
