/**
 * RV 馆藏修复读取服务（本地 HTTP，零运行时依赖，仅用 node:http）。
 *
 * 关键安全语义：
 *  - GET /api/entries/:id/pack 先做完整第一遍校验（所有命中块校验 +
 *    条目结构/长度/哈希/trailer 校验），全部通过后才 writeHead(200) 并
 *    流式发送 multipart 成对文件；任何失败都只返回带条目编号的 JSON 错误，
 *    客户端不可能先收到 200 或部分文件内容。
 *  - 块级故障（截断/校验失败/解压失败）由 BlockError 抛出，所有与该块
 *    相交的条目请求都会失败；条目级长度冲突只影响该条目。
 *  - 处理过程全流式、单块有界缓冲（≤4 MiB），不缓存整个条目。
 *  - 单次请求失败不影响进程；其他条目（含后续并发请求）继续可读。
 */

import { createServer, IncomingMessage, ServerResponse, Server } from 'node:http';
import { BackupStore } from './backup-store';
import { EntryError, BlockError, BackupError } from './format';
import { validateEntryContainer, pairFileChunks } from './entry-codec';
import { writePack } from './multipart';

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } as const;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const buf = Buffer.from(JSON.stringify(body, null, 2), 'utf8');
  res.writeHead(status, { ...JSON_HEADERS, 'content-length': String(buf.length) });
  res.end(buf);
}

function errorBody(entryId: string | null | undefined, err: unknown): { status: number; body: unknown; logCode: string } {
  if (err instanceof EntryError) {
    const status =
      err.code === 'ENTRY_NOT_FOUND' ? 404 : err.code === 'ENTRY_LENGTH_CONFLICT' ? 422 : 422;
    return {
      status,
      logCode: err.code,
      body: { ok: false, error: { code: err.code, entryId: err.entryId ?? entryId, message: err.message, details: err.details } },
    };
  }
  if (err instanceof BlockError) {
    // 块是备份物理层完整性问题：502 表示“上游封存数据不可读”，
    // 但错误体仍带请求的条目编号，且同一块的所有条目都会得到同类错误。
    return {
      status: 502,
      logCode: err.code,
      body: {
        ok: false,
        error: {
          code: err.code,
          entryId: entryId ?? null,
          message: err.message,
          details: err.details,
        },
      },
    };
  }
  if (err instanceof BackupError) {
    return {
      status: 500,
      logCode: err.code,
      body: { ok: false, error: { code: err.code, entryId: entryId ?? null, message: err.message } },
    };
  }
  return {
    status: 500,
    logCode: 'INTERNAL_ERROR',
    body: {
      ok: false,
      error: { code: 'INTERNAL_ERROR', entryId: entryId ?? null, message: (err as Error)?.message ?? String(err) },
    },
  };
}

function entryIdFromPath(pathname: string): string | null {
  const m = pathname.match(/^\/api\/entries\/([^/]+)\/pack\/?$/);
  return m ? decodeURIComponent(m[1]) : null;
}

export function createAppServer(store: BackupStore, logger: (line: string) => void = console.error): Server {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const started = Date.now();
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const method = req.method ?? 'GET';

    // 统一兜底：客户端中断等不影响进程。
    res.on('error', (e) => logger(`[res-error] ${(e as Error).message}`));

    (async () => {
      try {
        if (method === 'GET' && pathname === '/health') {
          sendJson(res, 200, {
            ok: true,
            service: 'rv-archive-reader',
            format: 'rv-bak/1',
            backupId: store.catalog.backupId,
            entryCount: store.catalog.entries.length,
            blockCount: store.blocks.length,
            maxBlockUncompressed: store.maxBlockUncompressed,
            memory: process.memoryUsage(),
          });
          return;
        }

        if (method === 'GET' && pathname === '/api/entries') {
          sendJson(res, 200, {
            ok: true,
            backupId: store.catalog.backupId,
            entries: store.catalog.entries.map((e) => ({ id: e.id, title: e.title ?? null, range: e.range })),
          });
          return;
        }

        if (method === 'GET' && pathname === '/api/debug/layout') {
          sendJson(res, 200, { ok: true, layout: store.layoutSummary() });
          return;
        }

        const packId = entryIdFromPath(pathname);
        if (packId !== null && method === 'GET') {
          const entry = store.findEntry(packId);
          if (!entry) {
            const { status, body } = errorBody(packId, new EntryError('ENTRY_NOT_FOUND', `目录中没有编号为 ${packId} 的条目`, packId));
            sendJson(res, status, body);
            logger(`[${Date.now() - started}ms] ${method} ${pathname} -> ${status} ENTRY_NOT_FOUND id=${packId}`);
            return;
          }

          // —— 第一遍：完整校验（不写任何响应头）——
          let validated;
          try {
            validated = await validateEntryContainer(packId, entry.range.length, store.entryChunks(entry));
          } catch (e) {
            const { status, body, logCode } = errorBody(packId, e);
            sendJson(res, status, body);
            logger(`[${Date.now() - started}ms] ${method} ${pathname} -> ${status} ${logCode} id=${packId}`);
            return;
          }

          // —— 第二遍：流式成对交付（此时才发送 200 与 multipart）——
          try {
            const chunks = pairFileChunks(
              store.entryChunks(entry),
              validated.payloadStart,
              [validated.files[0].length, validated.files[1].length],
            );
            await writePack(res, packId, validated.files, chunks);
            logger(
              `[${Date.now() - started}ms] ${method} ${pathname} -> 200 PACK id=${packId} ` +
                `files=${validated.files.map((f) => `${f.name}:${f.length}`).join(',')}`,
            );
          } catch (e) {
            // 理论上校验后卷稳定不会在此失败；若发生（如客户端中断/IO 错误），
            // 响应头可能已发出，只能记录；客户端中断属于正常情况。
            if (!res.headersSent) {
              const { status, body } = errorBody(packId, e);
              sendJson(res, status, body);
            } else {
              logger(`[delivery-error] id=${packId} ${(e as Error).message}`);
              try {
                res.destroy();
              } catch {
                /* ignore */
              }
            }
          }
          return;
        }

        if (method === 'GET') {
          sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `未知路径: ${pathname}` } });
          return;
        }
        sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '仅支持 GET' } });
      } catch (e) {
        logger(`[handler-fatal] ${pathname}: ${(e as Error).stack ?? e}`);
        if (!res.headersSent) {
          const { status, body } = errorBody(null, e);
          sendJson(res, status, body);
        } else {
          res.destroy();
        }
      }
    })();
  });

  return server;
}

export function startServer(store: BackupStore, host: string, port: number): Promise<Server> {
  const server = createAppServer(store);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve(server);
    });
  });
}
