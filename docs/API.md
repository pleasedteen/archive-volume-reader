# RV 读取服务 · HTTP 调用说明

服务为本地只读 HTTP 服务，默认监听 `127.0.0.1:18765`，仅使用 Node.js 内置 `http`，
无运行时第三方依赖。备份格式见 [`FORMAT.md`](./FORMAT.md)。

## 启动

```bash
npm install
npm run build
npm start                      # 等价于：
# node dist/src/cli.js --root fixtures/library --host 127.0.0.1 --port 18765
```

参数：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `--root` | `fixtures/library` | RV-BAK/1 备份集根目录（含 `catalog.json` 与 `volumes/`） |
| `--host` | `127.0.0.1` | 监听地址；本地使用建议保持回环 |
| `--port` | `18765` | 端口；传 `0` 由系统分配，就绪后 stdout 打印 `RV_SERVER_READY {...}` |

`npm run verify` 会以 `--port 0` 自行拉起独立服务子进程，不需要手动启动。

---

## 端点

### `GET /health`

健康与基本统计：

```bash
curl -s http://127.0.0.1:18765/health
```

```json
{
  "ok": true,
  "service": "rv-archive-reader",
  "format": "rv-bak/1",
  "backupId": "library-fixture-2026-12",
  "entryCount": 10,
  "blockCount": 143,
  "maxBlockUncompressed": 4194304,
  "memory": { "rss": 49377280, "heapUsed": 0, "...": "..." }
}
```

### `GET /api/entries`

返回完好条目目录（编号、标题、逻辑范围）：

```bash
curl -s http://127.0.0.1:18765/api/entries
```

```json
{
  "ok": true,
  "backupId": "library-fixture-2026-12",
  "entries": [
    { "id": "E-1001", "title": "青花缠枝莲纹盘·原始扫描",
      "range": { "offset": 536910106, "length": 85374 } }
  ]
}
```

### `GET /api/entries/:id/pack` —— 成对取回（核心接口）

按条目编号取回**两个文件的成对包**。成功响应：

- 状态 `200`；
- `Content-Type: multipart/mixed; boundary=rvpack-<id>-<hex>`；
- `Content-Length` 为整包精确字节数；
- `X-Entry-Id`、`X-Pack-Format: rv-pair/1`；
- 两个 part 顺序固定：`scan.tif`（原始扫描件）→ `calibration.json`（校色记录）；
- 每个 part 的响应头携带 `X-File-Name`（原始文件名）、`X-Size`、`X-SHA256`、
  `Content-Type` 与带条目前缀的 `Content-Disposition filename`。

**失败时不返回任何文件内容**：响应为非 2xx 与 JSON 错误体
`{ ok:false, error:{ code, entryId, message, details } }`。错误码与语义见
[`FORMAT.md` 第 4 节](./FORMAT.md#规则映射题目核心语义)。

示例：

```bash
# 查看响应头与错误体
curl -i http://127.0.0.1:18765/api/entries/E-1001/pack

# 块故障条目：HTTP 502 + BLOCK_CHECKSUM / BLOCK_TRUNCATED，带 entryId
curl -s http://127.0.0.1:18765/api/entries/E-3001/pack
curl -s http://127.0.0.1:18765/api/entries/E-4001/pack

# 长度冲突条目：HTTP 422 + ENTRY_LENGTH_CONFLICT（即使损坏在 256 MiB 末尾）
curl -s http://127.0.0.1:18765/api/entries/E-BIG-BAD/pack
```

### `GET /api/debug/layout`

只读布局摘要（复验与排障用）：卷列表与物理起点、每个块的逻辑偏移/长度、
是否跨卷、是否截断。`npm run verify` 用它断言“存在跨卷块与截断块”。

---

## 推荐客户端：fetch-cli（自动拆包 + 哈希校验 + 落盘）

```bash
node dist/src/fetch-cli.js \
  --url http://127.0.0.1:18765 \
  --entry E-1001 \
  --outdir ./downloads
```

输出：

```
  已保存 downloads/E-1001/scan.tif（80000 字节，SHA-256 1666b746…） [校验通过]
  已保存 downloads/E-1001/calibration.json（5224 字节，SHA-256 …） [校验通过]
条目 E-1001 的 2 个文件已成对交付到 downloads/E-1001
```

条目或块故障时打印 JSON 错误并以退出码 `1` 结束；编号缺失参数时退出码 `2`。

## 用 Node 流式解析成对包（无第三方依赖）

`src/multipart.ts` 同时导出服务端写入器与客户端拉取式解析器
`parseMultipartParts()`，可直接在自己的脚本中复用：

```ts
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { parseMultipartParts } from './dist/src/multipart.js';

// Node 18+ 内置全局 fetch，无需 import
const res = await fetch('http://127.0.0.1:18765/api/entries/E-1001/pack');
if (!res.ok) {
  console.error(await res.json());   // { error: { code, entryId, ... } }
  process.exit(1);
}
const boundary = /boundary=(?:"?)([^";]+)"?/i.exec(res.headers.get('content-type')!)![1];
const body = Readable.fromWeb(res.body!);
for await (const part of parseMultipartParts(body as any, boundary)) {
  const name = part.headers['x-file-name'];
  const hash = createHash('sha256');
  for await (const chunk of part.chunks) hash.update(chunk); // 可同时写盘
  console.log(name, part.headers['x-size'], hash.digest('hex'), part.headers['x-sha256']);
}
```

解析器是拉取式、跨 chunk 处理边界标记，不缓冲整个 part，因此 256 MiB 文件也不会
撑高客户端内存。

---

## 原子性与内存设计（对应题目硬约束）

### 1. 先完整校验，再发响应头（失败原子性）

处理器对每个 `pack` 请求执行两遍流水线：

1. **校验遍**：通过 `BackupStore.entryChunks()` 依次读取条目区间命中的**所有块**
   （每块完整读帧 → 解压 → 长度/SHA-256 校验），用 `validateEntryContainer()`
   流式解析 RVENTRY1：魔数/编号/版本/文件数、两个描述符的内部长度与哈希、
   两个文件的流式 SHA-256、以及末尾 trailer 的长度记录与目录范围比对。
   此期间**不调用 `writeHead`**。
2. 任一步抛错 → 直接写错误 JSON（状态码与错误码见上）。客户端看到的第一行响应
   就是错误状态，不可能先收到 `200` 或任何 multipart 内容。
3. 全部通过后，才 `writeHead(200, multipart ...)`，并用 `pairFileChunks()` 做第二遍
   流式读取与切分、`writePack()` 逐块发送。

题目特别要求“哪怕到条目末尾才发现损坏”：`E-BIG-BAD` 的冲突记录位于 256 MiB 条目
最后 24 字节的 trailer，校验遍必须读完全部载荷才报错；复验用原生 HTTP 客户端断言
该响应体只有数百字节 JSON。

### 2. 块故障连坐、长度冲突单条目

- 块读取/校验失败抛出 `BlockError`（带块序号、帧偏移），该条目请求失败；由于
  `blocksForRange()` 取区间相交的全部块且 `readBlock()` 校验整块，任何共享该块的
  条目在各自请求中都会命中同一故障块。
- 条目长度/哈希问题抛出 `EntryError`，只终止当前请求；存储索引、卷句柄、HTTP
  服务与其他请求完全不受影响。复验在同一进程内交错执行故障请求与完好请求并最终
  并发双读，证明进程级隔离与恢复。

### 3. 有界 RSS（并发 2×256 MiB ≤ 160 MiB）

- 不缓存目录条目内容、不缓存块、不缓存整个文件/响应；块索引只保存帧头元数据，
  内存与块数（143）无关。
- 每个解压块上限 4 MiB（`maxOutputLength = 4 MiB + 1`）；条目流产出的是解压块的
  视图切片，用完即释放。
- multipart 发送按 `res.write()` 返回值处理 `drain` 背压，socket 缓冲不会堆积。
- 两个并发请求各自只持有当前块与少量解析缓冲；本机多次运行实测服务进程峰值 RSS
  （`/proc/<pid>/status` 的 `VmHWM` 与 20 ms 采样 `VmRSS`）约 **102–106 MiB**。

### 4. 复验如何测量内存峰值

`src/verify.ts` 以子进程方式启动 `node dist/src/cli.js --port 0`（与复验客户端
不同进程），启动 `RssMonitor` 每 20 ms 读取
`/proc/<server-pid>/status` 中的 `VmRSS`/`VmHWM`；在并发双读窗口
（`Promise.all` 拉取 `E-BIG-OK` 与 `E-BIG-BAD`）前后标记相位峰值，结束后断言：

```
phasePeakRssKb <= 160 * 1024   且   VmHWM <= 160 * 1024
```

报告同时打印并发窗口采样峰值、内核 VmHWM 与全程采样峰值，并写入
`fixtures/verify-report.json`。

---

## 复验命令与退出码

```bash
npm run verify     # = npm run build && node dist/src/verify.js
npm test           # 同上（别名）
```

- 夹具缺失（`fixtures/.ready.json` 或 `catalog.json` 不存在）时自动运行
  `node dist/src/make-fixtures.js` 重建；夹具随项目提供，通常跳过。
- 全部 18 项断言通过且 RSS 达标 → 打印 `RESULT=PASS`，退出码 `0`；
  任一失败 → `RESULT=FAIL`，退出码 `1`，并输出服务端日志末尾便于排障；
  启动/夹具致命错误 → 退出码 `2`。
- 实测总耗时（本机）：夹具就绪时整条 `npm run verify`（含 tsc）约 5–8 s；
  夹具缺失需重建时约 9 s（要求 80 s 内）。

如需重建夹具：`npm run fixtures`（会先 `tsc` 再运行生成器，确定性覆盖
`fixtures/originals` 与 `fixtures/library`）。
