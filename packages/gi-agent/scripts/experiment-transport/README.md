# 实验传输件：请求体严格解码与预加载一致化

读者：维护 `output/` 下实验批次传输代码的工程师。

## 用途

把本地传输桥收到的 OpenAI-compatible HTTP 请求体按原始字节保存，做一次严格 UTF-8 解码，并给出可核验的字节数与 sha256。它解决 `route-discovery-crossdeck-audit-12` 暴露的问题：逐个 socket chunk 解码会在多字节字符内部切断 UTF-8 序列，把 1 个字符变成多个 U+FFFD，使桥收到的 JSON 与 native 发出的字节不再相等。

`route-discovery-crossdeck-audit-12/live/transport-defect.json` 保存了该问题的确定性复现：字符 `理`（U+7406，3 字节）在第 1 个字节后被切开时，旧实现得到的 user sha256 是 `305a92f8…`，整段解码是 `5c9be03f…`。

## 预加载一致化

`-13` 的付费进程在 native 建立首轮提示时失败：预检给 native 子进程加了 pinned assets，付费 runner 没有加；native 去 `https://static-data.piovium.org/api/v4/data/v6.3.0/CHS/all` 取静态数据，该地址返回 404，`assets-manager` 解构 `{ data }` 得到 undefined，进程在首个 HTTP 请求前退出。`providerCalls=0`、`$0`、无计划。这是 harness 输入失败，不是模型阴性。

`preload.mjs` 是唯一入口：

- `preflightNodeOptions({ baseNodeOptions })`：只含 pinned assets。
- `authorNodeOptions({ baseNodeOptions, loopbackFetch })`：pinned assets 在前，loopback-fetch 在后。
- `createExperimentPreload({ loopbackFetch, baseNodeOptions })`：一次返回上面两组，保证共享同一个 pinned 导入。
- `preloadManifest()`：记录顺序、模块 URL、pinned 数据 URL/sha256/字节数。

`pinned-assets.mjs` 由 `--import` 加载：

- 只读 `.scratch/v630_chs_all.json`，校验字节数 2,259,352 与 sha256 `3ec8a53b…`；
- 缺失、长度或 sha 不符时抛 `PinnedAssetsError`，进程不启动；
- 只服务精确的快照 URL；同一 host 的其它 URL 抛 `PINNED_ASSETS_FETCH_FORBIDDEN`，不调用原始 fetch，不联网回退。

模板见 `template/README.md`。

## 解码规则

1. 只接收 `Buffer`、`Uint8Array`、`ArrayBuffer`；收到 `string` 直接抛出 `NonByteChunkError`，因为字符串意味着调用方已经解码过，无法再证明与原始字节相等。
2. 累积到请求结束，`Buffer.concat` 之后解码一次；不逐个 chunk 解码。
3. 解码器使用 `new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })`；非法字节序列抛出 `InvalidUtf8Error`，不生成替换字符。
4. 解码后再执行 `Buffer.from(text, 'utf8')`，与原始字节逐字节比较；不相等同样抛出 `InvalidUtf8Error`。
5. 摘要里的 `bytes` 和 `sha256` 始终按原始字节计算；文本另有 `textBytes`、`textSha256`、`replacementChars`。
6. 请求体默认上限 50 MiB，超过上限抛出 `BodyTooLargeError`，错误对象保留已读字节的摘要。

## 用法

```js
import { readRawBody, verifySidecarEqualsFirstCall } from './raw-body.mjs'

const raw = await readRawBody(req, { label: 'bridge/http-1' })
const payload = JSON.parse(raw.text)
// raw.bytes / raw.sha256 / raw.chunkCount / raw.chunkBytes / raw.replacementChars

const check = verifySidecarEqualsFirstCall(sidecarText, {
  system: payload.messages[0].content,
  firstUser: payload.messages[1].content,
})
if (!check.ok) {
  // 写入拒绝记录；不要调用模型
  throw new Error('prompt 伴生文件与首轮请求不相等')
}
```

`raw-body.mjs` 的调用方需要把 `raw.bytes`、`raw.sha256`、`raw.chunkCount`、`raw.chunkBytes` 写入证据文件；这四个值用于区分“输入不同”和“传输损坏”。

## 对外接口

| 名称 | 作用 |
|---|---|
| `createRawBodyCollector(opts)` | 创建累积器。`push(chunk)` 追加字节，`finish()` 解码并返回摘要与文本。 |
| `readRawBody(stream, opts)` | 读取 `http.IncomingMessage` 等异步字节流，内部使用同一个累积器。 |
| `decodeUtf8Strict(buffer, opts)` | 对一份完整字节做严格解码，失败时抛出带原始摘要的错误。 |
| `summarizeRawBody(buffer, opts)` | 只按字节生成摘要，不解码。 |
| `renderPromptSidecar(system, firstUser)` | 生成 native prompt 伴生文件的精确文本。 |
| `parsePromptSidecar(text)` | 解析伴生文件，校验固定的标记与结尾换行。 |
| `verifySidecarEqualsFirstCall(text, expected)` | 判断伴生文件是否逐字等于首轮 `[system, user]`。 |
| `sha256Hex(buffer)` | 原始字节的 sha256。 |

错误类型：`RawBodyError`、`InvalidUtf8Error`、`BodyTooLargeError`、`NonByteChunkError`。错误对象带 `rawBytes`、`rawSha256`、`chunkCount`、`chunkBytes`，失败时也能写入证据。

`STRICT_UTF8_MODE` 是写进证据文件的解码方式字符串。修改解码实现时同步修改它，读取证据的代码就能区分新旧两种读数。

## 预加载接口

| 名称 | 作用 |
|---|---|
| `createExperimentPreload(opts)` | 一次生成 preflight/author 两组 `NODE_OPTIONS` 与 manifest；author 需要 `loopbackFetch`。 |
| `preflightNodeOptions(opts)` | 只含 pinned assets 的 `NODE_OPTIONS`。 |
| `authorNodeOptions(opts)` | pinned assets + loopback-fetch；缺少 loopback 抛错。 |
| `experimentNodeOptions(opts)` | 底层函数：保留 base token、按顺序追加、去重。 |
| `preloadManifest(opts)` | 记录 preload 顺序与 pinned 数据读数。 |
| `installPinnedAssets(opts)` | 读取并校验快照，安装 fetch 包装；失败抛 `PinnedAssetsError`。 |
| `PINNED_STATIC_DATA` | v6.3.0 CHS 快照的 URL、sha256、字节数、文件 URL。 |
| `pinnedAssetsState` | 安装状态与 `served` / `forbiddenAttempts` 计数。 |

## 测试

```bash
node --test packages/gi-agent/scripts/experiment-transport/raw-body.test.mjs   packages/gi-agent/scripts/experiment-transport/preload-parity.test.mjs
```

测试覆盖：

- 多字节样例在每一个两段切分位置（包括字符内部）都能逐字恢复；
- 多个小 chunk 的拼接；
- 异步可迭代流的读取；
- 非法 UTF-8（截断序列、孤立 continuation byte）失败并保留原始摘要；
- 真实编码的 U+FFFD 不被当成损坏；
- UTF-8 BOM 被保留，解码后重新编码与原始字节相等；
- `string` chunk 被拒绝；
- 请求体上限与空 body；
- prompt 伴生文件生成、解析、逐字核对，以及改动内容、多一个换行、缺空行、重复标记时的失败。

`preload-parity.test.mjs` 覆盖：

- 固定快照的字节数与 sha256 等于记录值；
- 同一构造函数生成的 preflight 与 author 两组 `NODE_OPTIONS` 共享同一个 pinned 导入，author 追加 loopback，顺序与去重正确；
- 两个子进程分别用 preflight 与 author 的 `NODE_OPTIONS` 加载 pinned assets，fetch 同一快照 URL 得到相同的字节数与 sha256；
- 同一 host 的其它 URL 抛 `PINNED_ASSETS_FETCH_FORBIDDEN`，原始 fetch 调用次数为 0；
- 快照缺失或 sha256 不符时，子进程在脚本执行前退出。

## 复用方式

- 批次入口放在 `output/` 下时，用相对路径导入本文件，不要复制实现。
- 本目录不在 `output/` 的忽略范围内，新批次可以长期引用同一份实现。
- `route-discovery-crossdeck-audit-13/live/author/bridge.mjs` 与 `live/preflight.mjs` 已经这样使用。
- 批次入口的 `NODE_OPTIONS` 用 `preload.mjs` 的构造函数生成；不要复制 `pinned-assets.mjs`，也不要手写 `--import` 列表。

## 限制

- 只处理完整请求体，不支持边读边解码。需要流式处理时要另写实现，不能复用本模块。
- 空请求体判为错误。
- `parsePromptSidecar` 只接受当前 native 格式：`# SYSTEM`、空行、system、空行、`# USER（首轮）`、空行、user、一个结尾换行。格式变化时同步修改 `PROMPT_SIDECAR`、解析函数与测试。
- 请求体上限是固定常量，需要更大上限时由调用方传 `maxBytes`；证据里会记录实际上限。
- `pinned-assets.mjs` 固定 v6.3.0 CHS 快照。换版本需要新的快照文件与 sha；不允许直接联网取静态牌表。
