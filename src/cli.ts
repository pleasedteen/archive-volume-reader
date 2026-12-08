/**
 * 服务进程入口：
 *   node dist/src/cli.js --root fixtures/library --host 127.0.0.1 --port 18765
 * 使用 --port 0 时由操作系统分配端口，并在就绪后打印：
 *   RV_SERVER_READY {"port":<n>,"pid":<pid>}
 * 复验脚本据此发现端口。
 */

import { parseArgs } from 'node:util';
import { BackupStore } from './backup-store';
import { startServer } from './server';

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      root: { type: 'string', default: 'fixtures/library' },
      host: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string', default: '18765' },
    },
    strict: false,
  });

  const root = String(values.root);
  const host = String(values.host);
  const port = Number(values.port);

  const store = BackupStore.open(root);
  const server = await startServer(store, host, port);
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;

  process.stdout.write(`RV_SERVER_READY ${JSON.stringify({ port: actualPort, pid: process.pid, root })}\n`);
  console.error(
    `[rv-reader] backup=${store.catalog.backupId} entries=${store.catalog.entries.length} blocks=${store.blocks.length} ` +
      `crossVolume=${store.layoutSummary().crossVolumeBlockCount} truncated=${store.layoutSummary().truncatedBlockCount} ` +
      `listening on http://${host}:${actualPort}`,
  );

  const shutdown = (sig: string) => {
    console.error(`[rv-reader] received ${sig}, shutting down`);
    server.close(() => {
      store.close();
      process.exit(0);
    });
    // 强制退出兜底（保持本地服务可被复验脚本回收）。
    setTimeout(() => {
      store.close();
      process.exit(0);
    }, 2000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((e) => {
  console.error('[rv-reader] fatal:', e);
  process.exit(1);
});
