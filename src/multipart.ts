/**
 * 成对文件的 multipart/mixed 封装（HTTP 层“两个文件成对交付”）。
 *
 * 服务端 writePack() 在条目完整校验通过后才调用；逐块写入并处理背压，
 * 不把 256 MiB 文件读入内存。
 *
 * 客户端 parseMultipartParts() 是拉取式流式解析器：逐个产出 part，
 * 调用方消费 part.chunks 时解析器按需从底层流读取，可同时哈希/落盘，
 * 内存占用与文件大小无关。fetch 的 web body 可用 Readable.fromWeb() 转换。
 */

import type { ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { FileDescriptor } from './entry-codec';

export interface PackPartMeta {
  /** 条目内原始文件名，如 scan.tif */
  fileName: string;
  /** 下载文件名（带条目编号前缀，避免重名）。 */
  downloadName: string;
  contentType: string;
  size: number;
  sha256: string;
}

export function generateBoundary(entryId: string): string {
  return `rvpack-${entryId.replace(/[^A-Za-z0-9._-]/g, '_')}-${randomBytes(8).toString('hex')}`;
}

export function contentTypeFor(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.tif') || lower.endsWith('.tiff')) return 'image/tiff';
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  return 'application/octet-stream';
}

function partHeaderBuffer(meta: PackPartMeta, boundary: string): Buffer {
  const lines = [
    `--${boundary}`,
    `Content-Type: ${meta.contentType}`,
    `Content-Disposition: attachment; filename="${meta.downloadName}"`,
    `X-File-Name: ${meta.fileName}`,
    `X-Size: ${meta.size}`,
    `X-SHA256: ${meta.sha256}`,
    '',
    '',
  ];
  return Buffer.from(lines.join('\r\n'), 'utf8');
}

function closingDelimiter(boundary: string, last: boolean): Buffer {
  return Buffer.from(last ? `--${boundary}--\r\n` : `--${boundary}\r\n`, 'ascii');
}

/** 计算 multipart 响应体精确长度（与 writePack 实际写出的字节严格一致）。 */
export function computePackLength(parts: PackPartMeta[], boundary: string): number {
  let total = 0;
  for (const p of parts) {
    // partHeaderBuffer 以 "--boundary\r\n" 分隔行开头、以头部结束 CRLF CRLF 结尾。
    total += partHeaderBuffer(p, boundary).length;
    total += p.size;
    // 每个载荷之后写出的 CRLF（作为下一个边界分隔行的前导 CRLF / 末段闭合前导）。
    total += 2;
  }
  // 最后的闭合分隔符 "--boundary--\r\n"。
  total += Buffer.from(`--${boundary}--\r\n`, 'ascii').length;
  return total;
}

async function writeChunk(res: ServerResponse, chunk: Buffer): Promise<void> {
  if (!res.writable) throw new Error('响应已关闭，无法继续写入');
  const ok = res.write(chunk);
  if (ok === false) {
    await new Promise<void>((resolve, reject) => {
      const onDrain = () => {
        res.off('error', onError);
        resolve();
      };
      const onError = (e: Error) => {
        res.off('drain', onDrain);
        reject(e);
      };
      res.once('drain', onDrain);
      res.once('error', onError);
    });
  }
}

/**
 * 把已校验条目的两个文件块流写成 multipart 响应。
 * fileChunks 由 pairFileChunks() 产出 { index, data }，按 index 顺序消费。
 */
export async function writePack(
  res: ServerResponse,
  entryId: string,
  files: FileDescriptor[],
  fileChunks: AsyncIterable<{ index: 0 | 1; data: Buffer }>,
): Promise<{ boundary: string; length: number }> {
  const boundary = generateBoundary(entryId);
  const metas: PackPartMeta[] = files.map((f) => ({
    fileName: f.name,
    downloadName: `${entryId}-${f.name}`,
    contentType: contentTypeFor(f.name),
    size: f.length,
    sha256: f.sha256.toString('hex'),
  }));
  const length = computePackLength(metas, boundary);

  res.writeHead(200, {
    'Content-Type': `multipart/mixed; boundary=${boundary}`,
    'Content-Length': String(length),
    'X-Entry-Id': entryId,
    'X-Pack-Format': 'rv-pair/1',
    'Cache-Control': 'no-store',
  });

  await writeChunk(res, partHeaderBuffer(metas[0], boundary));
  let currentIndex = 0;
  for await (const { index, data } of fileChunks) {
    if (index !== currentIndex) {
      // 一个文件结束：写载荷后的 CRLF 与下一部分的头（含新的分隔行）。
      await writeChunk(res, Buffer.from('\r\n', 'ascii'));
      await writeChunk(res, partHeaderBuffer(metas[index], boundary));
      currentIndex = index;
    }
    await writeChunk(res, data);
  }
  // 第二个文件结束后的 CRLF 与闭合分隔符。
  await writeChunk(res, Buffer.from('\r\n', 'ascii'));
  await writeChunk(res, closingDelimiter(boundary, true));
  res.end();
  return { boundary, length };
}

export interface ParsedPart {
  headers: Record<string, string>;
  /** 该 part 载荷的数据块（已去除 multipart 分隔符与前导 CRLF）。 */
  chunks: AsyncIterable<Buffer>;
}

function startsWithBuf(buf: Buffer, prefix: Buffer): boolean {
  return buf.length >= prefix.length && buf.subarray(0, prefix.length).equals(prefix);
}

/**
 * 拉取式 multipart 读取器。严格顺序：readLine/readHeaders → body() 消费完
 * → afterBody() 处理分隔符后缀 → 下一个 readHeaders。
 */
class MultipartReader {
  private readonly iterator: AsyncIterator<Buffer>;
  private carry: Buffer = Buffer.alloc(0);
  /** 载荷结束标记：CRLF + "--" + boundary。 */
  private readonly mark: Buffer;
  private readonly crlf = Buffer.from('\r\n', 'ascii');

  constructor(stream: AsyncIterable<Buffer>, boundary: string) {
    this.iterator = stream[Symbol.asyncIterator]();
    this.mark = Buffer.concat([Buffer.from('\r\n--', 'ascii'), Buffer.from(boundary, 'ascii')]);
  }

  /** 读取一行（不含 CRLF）；跨行的分块自动拼接。 */
  async readLine(): Promise<Buffer> {
    for (;;) {
      const idx = this.carry.indexOf(this.crlf);
      if (idx >= 0) {
        const line = Buffer.from(this.carry.subarray(0, idx));
        this.carry = this.carry.subarray(idx + 2);
        return line;
      }
      const next = await this.iterator.next();
      if (next.done) {
        const rest = this.carry;
        this.carry = Buffer.alloc(0);
        return Buffer.from(rest);
      }
      this.carry = this.carry.length ? Buffer.concat([this.carry, next.value]) : next.value;
    }
  }

  /** 读取 part 头部直到空行，返回小写键的 headers。 */
  async readHeaders(): Promise<Record<string, string>> {
    const headers: Record<string, string> = {};
    for (;;) {
      const line = (await this.readLine()).toString('utf8');
      if (line.length === 0) return headers;
      const idx = line.indexOf(':');
      if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
    }
  }

  /**
   * 产出当前 part 的载荷块；遇到结束标记时停止，并把标记之后的字节
   * 留在 carry 中供 afterBody()/readHeaders() 使用。
   */
  async *body(): AsyncGenerator<Buffer> {
    let pending = this.carry;
    this.carry = Buffer.alloc(0);
    let tail = Buffer.alloc(0); // 上一段末尾可能是标记前缀的字节

    for (;;) {
      const data = tail.length ? Buffer.concat([tail, pending]) : pending;
      pending = Buffer.alloc(0);

      const idx = data.indexOf(this.mark);
      if (idx >= 0) {
        if (idx > 0) yield data.subarray(0, idx);
        this.carry = Buffer.from(data.subarray(idx + this.mark.length));
        return;
      }
      const keep = Math.min(this.mark.length - 1, data.length);
      const safeEnd = data.length - keep;
      if (safeEnd > 0) yield data.subarray(0, safeEnd);
      tail = Buffer.from(data.subarray(safeEnd));

      const next = await this.iterator.next();
      if (next.done) {
        if (tail.length) yield tail;
        return;
      }
      pending = next.value;
    }
  }

  /**
   * 消费边界标记之后的后缀：
   *   下一 part：CRLF（分隔行结束）→ closing=false
   *   最后 part："--" 加可选 CRLF → closing=true
   */
  async afterBody(): Promise<{ closing: boolean }> {
    while (this.carry.length < 2) {
      const next = await this.iterator.next();
      if (next.done) break;
      this.carry = this.carry.length ? Buffer.concat([this.carry, next.value]) : next.value;
    }
    if (this.carry.length >= 2 && this.carry[0] === 0x2d && this.carry[1] === 0x2d) {
      this.carry = this.carry.subarray(2);
      if (startsWithBuf(this.carry, this.crlf)) this.carry = this.carry.subarray(2);
      return { closing: true };
    }
    if (startsWithBuf(this.carry, this.crlf)) this.carry = this.carry.subarray(2);
    return { closing: false };
  }
}

/**
 * 流式解析 multipart/mixed 响应。调用方必须完整消费每个 part 的 chunks
 * 后再请求下一个 part（标准顺序用法）。
 */
export async function* parseMultipartParts(
  stream: AsyncIterable<Buffer>,
  boundary: string,
): AsyncGenerator<ParsedPart> {
  const reader = new MultipartReader(stream, boundary);
  const firstLine = (await reader.readLine()).toString('ascii');
  if (firstLine !== `--${boundary}`) {
    throw new Error(`multipart 起始分隔符不匹配：期望 "--${boundary}"，实际 "${firstLine.slice(0, 120)}"`);
  }
  for (;;) {
    const headers = await reader.readHeaders();
    yield { headers, chunks: reader.body() };
    const { closing } = await reader.afterBody();
    if (closing) return;
  }
}
