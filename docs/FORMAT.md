# RV-BAK/1 封存分卷备份格式规范

版本：`rv-bak/1`（目录格式标识 `rv-catalog/1`）
实现：`src/format.ts`、`src/entry-codec.ts`、`src/backup-store.ts`、`src/make-fixtures.ts`

本格式面向馆藏修复场景：条目目录与卷文件在读取期间保持稳定；备份由若干**分卷**组成，
压缩块可以跨卷，条目可以跨多个块，相邻条目可以共用同一个块。服务端按目录编号取条目，
成对还原“原始扫描件 + 校色记录”，并在任何响应字节发出前完成完整性与长度校验。

---

## 1. 三层结构

```
备份集根目录/
  catalog.json                 # 条目目录（完好、权威）
  volumes/
    vol-0000.bin               # 分卷 0：块帧字节流的连续切片
    vol-0001.bin               # 分卷 1：块帧字节流的连续切片
    ...
```

- **物理层（块帧流）**：`catalog.volumes[]` 按数组顺序列出的卷文件，其字节**首尾拼接**
  构成一条连续的“块帧字节流”。每个块帧（Block Frame）自描述、顺序排列；一个块帧的
  字节可以跨越两个（或更多）卷文件的边界。卷本身没有文件头，就是帧流的裸切片。
- **逻辑层（解压流）**：把每个块帧的载荷解压后，按块序号首尾相接，得到一条连续的
  逻辑字节流。块与逻辑区间一一对应、连续划分。
- **条目层（RVENTRY1 容器）**：`catalog.entries[].range = { offset, length }` 是条目在
  逻辑流中的**半开区间** `[offset, offset + length)`。条目字节是一个 RVENTRY1 容器，
  内含两个文件（扫描件、校色记录）。

坐标换算示例：块 `i` 的逻辑区间为
`[Σ_{j<i} uncompressedLength_j, Σ_{j≤i} uncompressedLength_j)`。
读取一个条目时，取所有与 `[offset, offset+length)` **相交**的块，对每个块做完整校验
（校验覆盖整个块，包括属于相邻条目的字节），再把块内属于该条目区间的部分裁剪出来。

因此：

- 条目跨块 → 顺序读取多个块拼接；
- 相邻条目共用块 → 同一块的解压结果同时包含两个条目的字节，块校验对两者共同生效；
- 块故障 → 所有与该块相交的条目都必须读取失败（“连坐”）。

---

## 2. catalog.json（条目目录）

```json
{
  "format": "rv-catalog/1",
  "formatVersion": 1,
  "backupId": "library-fixture-2026-12",
  "generatedBy": "src/make-fixtures.ts",
  "maxBlockUncompressed": 4194304,
  "volumeMaxBytes": 262144,
  "volumes": ["volumes/vol-0000.bin", "volumes/vol-0001.bin"],
  "entries": [
    { "id": "E-1001", "title": "青花缠枝莲纹盘·原始扫描",
      "range": { "offset": 536910106, "length": 85374 } }
  ]
}
```

| 字段 | 说明 |
| --- | --- |
| `format` | 固定 `"rv-catalog/1"` |
| `maxBlockUncompressed` | 单个块解压后最大字节数，固定 `4194304`（4 MiB） |
| `volumes` | 分卷相对路径（相对备份根目录），**顺序即帧流拼接顺序** |
| `entries[].id` | 条目编号，HTTP 请求与错误响应均使用它 |
| `entries[].range.offset/length` | 条目在逻辑解压流中的半开区间；`length` 必须等于条目容器实际字节数 |

目录被视为完好且权威：服务端启动时读取一次并建立块索引；读取期间不修改目录与卷。

---

## 3. 块帧（Block Frame）二进制布局

多字节整数均为**小端序**。帧头固定 **48 字节**，后接压缩载荷：

| 偏移 | 长度 | 字段 | 说明 |
| --- | --- | --- | --- |
| 0 | 4 | `magic` | 固定 `"RVB1"`（`52 56 42 31`） |
| 4 | 1 | `version` | 固定 `1` |
| 5 | 1 | `flags` | bit0 = `1` 表示载荷为 raw DEFLATE（`zlib.inflateRaw`） |
| 6 | 2 | `headerLength` | 固定 `48` |
| 8 | 4 | `uncompressedLength` | 解压后字节数，`1..4194304` |
| 12 | 4 | `compressedLength` | 压缩载荷字节数 |
| 16 | 32 | `sha256` | **解压载荷**的 SHA-256 |
| 48 | `compressedLength` | `payload` | raw DEFLATE 数据 |

帧总长度 = `48 + compressedLength`。

### 完整性与故障判定

服务端对每个被条目命中的块执行：

1. 按帧流全局偏移读取完整 48 字节帧头与 `compressedLength` 载荷；读取跨越卷边界时
   自动跨卷拼接；字节不足（卷被截短）→ `BLOCK_TRUNCATED`。
2. 校验 magic / version / headerLength / `uncompressedLength` 范围 → 非法则
   `BLOCK_FRAME_INVALID`。
3. raw DEFLATE 解压（设置 `maxOutputLength = 4 MiB + 1` 防膨胀）；解压失败 →
   `BLOCK_DECODE_FAILED`。
4. 解压长度必须等于帧头 `uncompressedLength`，且 ≤ 4 MiB，否则
   `BLOCK_DECODE_FAILED` / `BLOCK_FRAME_INVALID`。
5. 计算解压载荷 SHA-256 并与帧头 `sha256` 比较；不符 → `BLOCK_CHECKSUM`。

以上任一**块级**故障都使所有与该块逻辑区间相交的条目请求失败，错误体携带请求的
`entryId` 与块序号/帧偏移。服务进程不因此退出，块索引与其他块继续可用。

> 夹具中的两类物理故障由生成器确定性构造：
> - `E-3001/E-3002` 共享的块 `#137`：帧结构与长度完全正常、载荷可解压，但帧头
>   SHA-256 写入了错误值（模拟完整性校验失败）。
> - `E-4001/E-4002` 共享的末块 `#142`：其帧是末卷中的最后一帧，生成后把末卷截去
>   半帧字节，帧声明长度超出实际卷字节（模拟块截断）。

---

## 4. 条目容器 RVENTRY1

条目字节严格占据目录 `range.length` 个逻辑字节，布局如下：

```
偏移   长度      字段
0      8         magic = "RVENTRY1"
8      1         idLength N（1..255）
9      N         entryId，UTF-8（必须与目录编号一致）
9+N    2         headerVersion = 1（u16 LE）
11+N   1         fileCount = 2
─── 文件描述符，重复 fileCount 次 ───
       2         nameLength M（u16 LE）
       M         name，UTF-8 原始文件名（scan.tif / calibration.json）
       8         fileLength（u64 LE）—— 条目内部记载的文件长度
       32        sha256(该文件载荷)
─── 文件载荷区 ───
       file[0].fileLength 字节   （原始扫描件）
       file[1].fileLength 字节   （校色记录）
─── 末尾 Trailer（固定 24 字节，位于条目最末尾）───
       8         trailerMagic = "RVETRAIL"
       8         recordedFilesLength（u64 LE）= Σ 描述符 fileLength
       8         recordedEntryLength（u64 LE）= 条目总字节数
```

设前缀（魔数/编号/版本/计数 + 全部描述符）长度为 `H`，两个文件记载长度之和为
`F = L0 + L1`，trailer 长度 `T = 24`，目录范围长度为 `R`。合法条目必须满足：

```
H + F + T == R
trailer.recordedFilesLength == F
trailer.recordedEntryLength == R
每个文件载荷的实际 SHA-256 == 描述符记载值
entryId（内部） == 请求的目录编号
```

### 规则映射（题目核心语义）

| 情况 | 发现时机 | 错误码 | 影响范围 |
| --- | --- | --- | --- |
| 块截断 / 帧读不全 | 读块时 | `BLOCK_TRUNCATED` | 所有依赖该块的条目 |
| 块 SHA-256 不符 / 解压失败 | 读块时 | `BLOCK_CHECKSUM` / `BLOCK_DECODE_FAILED` | 所有依赖该块的条目 |
| 块结构非法 | 扫描/读块 | `BLOCK_FRAME_INVALID` | 所有依赖该块的条目 |
| 描述符文件长度之和 + 结构开销 ≠ 目录范围 `R` | 解析描述符后（校验第一遍） | `ENTRY_LENGTH_CONFLICT` | **仅该条目** |
| trailer 记载长度与 `R` 或 `F` 不符 | **流式读完整个条目、读到末尾 trailer 时** | `ENTRY_LENGTH_CONFLICT` | **仅该条目** |
| 文件载荷 SHA-256 与描述符不符 | 流式哈希时 | `ENTRY_FILE_CHECKSUM` | 仅该条目 |
| 魔数/版本/文件数/内部编号异常 | 解析头部时 | `ENTRY_FORMAT_INVALID` / `ENTRY_ID_MISMATCH` | 仅该条目 |
| 目录中无此编号 | 路由查找 | `ENTRY_NOT_FOUND`（HTTP 404） | 仅该请求 |

关键点：块完好意味着逻辑字节流可信；此时条目内部长度记录与目录范围的冲突是
**条目自身**的问题，不得连累共享同一好块的相邻条目。反之，块本身不可信时，
块内所有条目的字节都无法保证，必须全部失败。

### 夹具中的两个长度冲突

- `E-2001`：描述符中 `scan.tif` 的 `fileLength` 被故意写成真实长度 + 64，导致
  `H + F + T ≠ R`，服务端在第一遍校验中判定 `ENTRY_LENGTH_CONFLICT`；与其共享块的
  `E-2002` 正常交付。
- `E-BIG-BAD`（256 MiB）：两个描述符与全部载荷、哈希均正确，但末尾 trailer 的
  `recordedEntryLength` 被写成真实长度 + 1024。服务端必须流式处理完约 256 MiB
  载荷、在条目最后 24 字节处才发现冲突——这验证了“损坏到末尾才发现也不会先发出
  成功状态或部分内容”。

---

## 5. HTTP 成对封装（rv-pair/1）

校验通过后，服务端用 `multipart/mixed` 把两个文件作为**一个响应**交付：

```
Content-Type: multipart/mixed; boundary=rvpack-<entryId>-<16hex>
Content-Length: <精确字节数>
X-Entry-Id: <entryId>
X-Pack-Format: rv-pair/1

--rvpack-...
Content-Type: image/tiff
Content-Disposition: attachment; filename="<entryId>-scan.tif"
X-File-Name: scan.tif
X-Size: 268435456
X-SHA256: <hex>

<scan.tif 原始字节>
--rvpack-...
Content-Type: application/json
Content-Disposition: attachment; filename="<entryId>-calibration.json"
X-File-Name: calibration.json
X-Size: <n>
X-SHA256: <hex>

<calibration.json 原始字节>
--rvpack-...--
```

part 顺序固定为描述符顺序（扫描件在前、校色记录在后）；`X-File-Name` 是条目内原始
文件名，`filename` 下载名带条目编号前缀以防重名。响应体长度由 `computePackLength()`
按实际写出字节精确计算。

错误响应统一为 JSON：

```json
{
  "ok": false,
  "error": {
    "code": "ENTRY_LENGTH_CONFLICT",
    "entryId": "E-BIG-BAD",
    "message": "条目 E-BIG-BAD 末尾记载的条目长度 ... 与目录范围 ... 冲突 ...",
    "details": { "catalogLength": 268455075, "recordedEntryLength": 268456099 }
  }
}
```

HTTP 状态码：`404 ENTRY_NOT_FOUND`；`422` 条目级完整性/长度错误；
`502` 块级物理完整性错误（截断/校验/解压/帧非法）；`405` 方法不允许；`500` 其他。

---

## 6. 字节一致性与可复现性

- 生成器先把每个条目的两个原始文件写入 `fixtures/originals/<id>/` 并计算 SHA-256，
  清单见 `fixtures/originals-manifest.json`；随后才把同一批字节封入备份。
- 复验客户端对每个交付 part 流式计算 SHA-256，与 part 头、原件清单三方比对，
  并把落盘文件与原件执行 `cmp`。
- 所有随机图案使用固定种子的确定性 PRNG；`npm run fixtures` 可随时重建完全相同的夹具
  （边界等运行期随机值只出现在 HTTP 响应中）。
