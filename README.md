# RV 馆藏修复备份读取服务（rv-archive-reader）

用 **TypeScript + Node.js（仅内置模块，零运行时第三方依赖）** 实现的本地 HTTP 读取服务。
馆藏修复员按条目编号，从封存的 **RV-BAK/1 分卷备份**中**成对取回**原始扫描件（`scan.tif`）
与校色记录（`calibration.json`），交付字节与原件逐字节一致（SHA-256 + `cmp` 双重核对）。

本项目同时交付：备份格式规范、HTTP 调用说明、可复现的本地夹具，以及**一条复验命令**
`npm run verify`。在当前环境（Node v22.23.4 / 6 核 / Linux）实测：

| 指标 | 实测值（本机多次运行） | 要求 |
| --- | --- | --- |
| `npm run verify` 总耗时（夹具已存在，含 tsc） | **约 5–8 s** | ≤ 80 s |
| 冷启动（夹具缺失，自动重建 2×256 MiB 原件与备份） | **约 9 s** | ≤ 80 s |
| 并发双读（2×256 MiB，其一末尾损坏）服务进程峰值 RSS | **约 102–106 MiB（VmHWM 与采样峰值一致）** | ≤ 160 MiB |
| 复验断言 | **18 / 18 PASS，`RESULT=PASS`** | 全通过 |

## 一条复验命令

```bash
npm install        # 仅安装 devDependencies：typescript、@types/node
npm run verify     # 构建 → 自检/必要时生成夹具 → 启动独立服务进程 → 全场景断言 → 打印内存峰值
```

命令结束时在 stdout 打印逐项 `[PASS]/[FAIL]`、汇总、`复验耗时`、
`服务进程并发阶段峰值 RSS`、`VmHWM` 与 `RESULT=PASS/FAIL`，并把机器可读结果写入
`fixtures/verify-report.json`；任何断言失败或 RSS 超限时退出码非 0。

> 80 秒计时口径是“装好依赖之后运行该命令”。`npm run verify` 内部会先 `tsc` 构建；
> 夹具已随项目提供（`fixtures/originals`、`fixtures/library`），正常运行不会重新生成。

## 它如何满足题目中的每条规则

- **成对交付、字节一致**：`GET /api/entries/:id/pack` 返回 `multipart/mixed`，
  恰好两个 part（扫描件 + 校色记录），每个 part 带 `X-Size`/`X-SHA256`；
  复验脚本流式拆包、边收边算哈希、落盘后与 `fixtures/originals` 原件 `cmp`。
- **目录完好、卷稳定**：启动时读取 `catalog.json` 并扫描块索引；读取全程以只读方式
  访问卷文件，复验期间不修改任何夹具。
- **压缩块跨卷 / 条目跨块 / 相邻条目共用块**：卷是块帧字节流的连续切片，帧可跨卷；
  块解压结果首尾相接构成逻辑流，目录 `range` 是逻辑坐标；256 MiB 条目按 4 MiB 分块
  （每条 ~64 块），夹具中 20 个块跨卷、大条目接缝块 `#64` 被 `E-BIG-OK`/`E-BIG-BAD`
  共享、小条目接缝落在同一块内。
- **块截断 / 校验失败 → 所有依赖条目失败**：块读取时做完整帧读取、raw-deflate 解压、
  长度与 SHA-256 校验。夹具中坏校验块 `#137` 同时被 `E-3001`、`E-3002` 依赖，
  截断尾块 `#142` 同时被 `E-4001`、`E-4002` 依赖，四个请求均得到带条目编号的
  `502 BLOCK_CHECKSUM` / `502 BLOCK_TRUNCATED`。
- **块完好但内部文件长度与目录范围冲突 → 仅该条目失败**：`E-2001` 描述符长度被伪造
  （→ `422 ENTRY_LENGTH_CONFLICT`），与其共享块的邻居 `E-2002` 仍完整交付；
  `E-BIG-BAD`（256 MiB）的末尾 trailer 长度记录被篡改，服务端流式读完整个条目、
  到末尾才发现冲突并报错。
- **末尾才发现损坏也不会先发出成功状态/部分内容**：处理器对每个请求先跑**完整第一遍
  校验**（所有命中块校验 + 条目结构 + 文件哈希 + 末尾 trailer），全部通过后才
  `writeHead(200)` 并开始第二遍流式交付。复验用原生 socket 客户端断言坏条目响应
  首行即 `HTTP/1.1 422`、体为小体积 JSON 且含条目编号。
- **同一进程后续仍可读完好条目**：所有故障都以响应错误结束，不关闭进程、不污染索引；
  复验在故障序列后、并发大读后多次重读 `E-1001`/`E-1002` 均成功。
- **RSS ≤ 160 MiB**：服务端不缓存任何完整条目/文件，每个块解压缓冲 ≤ 4 MiB，
  multipart 写入按 `drain` 背压；复验以 20 ms 采样服务进程 `/proc/<pid>/status`
  的 `VmRSS` 并读取内核峰值 `VmHWM`，并发窗口多次运行实测约 102–106 MiB（上限 160 MiB）。

## 本地使用

```bash
# 启动服务（默认 127.0.0.1:18765，根目录 fixtures/library）
npm start

# 另一个终端：列出目录 / 健康检查
curl -s http://127.0.0.1:18765/api/entries | less
curl -s http://127.0.0.1:18765/health

# 成对取回某个条目（自动拆成 scan.tif 与 calibration.json 并校验哈希）
node dist/src/fetch-cli.js --url http://127.0.0.1:18765 --entry E-1001 --outdir ./downloads

# 或直接看原始 multipart 响应
curl -i http://127.0.0.1:18765/api/entries/E-1001/pack
```

服务也支持任意备份根目录与端口：

```bash
node dist/src/cli.js --root /path/to/library --host 127.0.0.1 --port 18765
```

## 夹具场景表（`fixtures/library/catalog.json`，共 10 条）

| 编号 | 角色 | 预期行为 |
| --- | --- | --- |
| `E-BIG-OK` | 两个 256 MiB 大条目之一，完好 | 并发下完整交付，两文件字节=原件 |
| `E-BIG-BAD` | 256 MiB，末尾 trailer 长度记录损坏 | 读完到末尾 → `422 ENTRY_LENGTH_CONFLICT`，无任何成功响应/内容 |
| `E-1001` / `E-1002` | 小而完好，相邻且共享块 | 200 成对交付，哈希+cmp 一致 |
| `E-2001` | 描述符内文件长度与目录范围冲突（块全完好） | `422 ENTRY_LENGTH_CONFLICT`，仅本条目失败 |
| `E-2002` | 与 `E-2001` 共享块的完好邻居 | 200 成对交付 |
| `E-3001` / `E-3002` | 共用一个 SHA-256 错误块 | 均 `502 BLOCK_CHECKSUM`（块故障连坐） |
| `E-4001` / `E-4002` | 共用最后一个被截半的块 | 均 `502 BLOCK_TRUNCATED`（块故障连坐） |

夹具由 `src/make-fixtures.ts` 确定性生成（固定种子），可随时用 `npm run fixtures` 重建；
原始文件清单位于 `fixtures/originals-manifest.json`。

## 目录结构

```
src/
  format.ts          RV-BAK/1 常量、块帧头编解码、错误类型
  entry-codec.ts     RVENTRY1 容器构造/流式校验/双文件切分
  backup-store.ts    卷拼接读取、块索引扫描、块校验、条目逻辑流
  multipart.ts       成对包的服务端流式写入 + 客户端流式解析
  server.ts          HTTP 路由与“先校验后响应”语义
  cli.ts             服务进程入口
  fetch-cli.ts       修复员用的成对取回命令行客户端
  make-fixtures.ts   本地夹具生成器（含全部故障几何）
  verify.ts          一条复验命令的实现（场景断言 + RSS 采样）
docs/
  FORMAT.md          备份格式规范（备份格式说明）
  API.md             HTTP 调用说明与内存/原子性设计
fixtures/
  originals/<id>/    每个条目的两个原始文件（比对基准，含 2×256 MiB）
  originals-manifest.json
  library/           RV-BAK/1 备份集（catalog.json + volumes/vol-*.bin）
  .ready.json        夹具生成标记
  verify-report.json 最近一次复验的机器可读结果
```

## 文档

- [备份格式规范 `docs/FORMAT.md`](docs/FORMAT.md)
- [HTTP 调用说明 `docs/API.md`](docs/API.md)
