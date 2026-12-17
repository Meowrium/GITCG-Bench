# 新批次预加载模板

本文件是模板，不是可运行的实验批次。目标：预检与付费 runner 使用同一组 `NODE_OPTIONS`，避免 `-13` 的 harness 输入失败。

## 预检

```js
import { preflightNodeOptions } from '../preload.mjs'

const NODE_OPTIONS = preflightNodeOptions({
  baseNodeOptions: process.env.NODE_OPTIONS,
})

spawn(cmd, {
  env: {
    ...process.env,
    NODE_OPTIONS,
    OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
    OPENAI_API_KEY: 'local-preflight',
  },
})
```

预检只加载 pinned assets；本地 responder 收到首轮请求后返回 400，provider 调用为 0。

## 付费 runner

```js
import { authorNodeOptions } from '../preload.mjs'

const NODE_OPTIONS = authorNodeOptions({
  baseNodeOptions: process.env.NODE_OPTIONS,
  loopbackFetch: new URL('./loopback-fetch.mjs', import.meta.url),
})
```

付费 runner 在同一 pinned assets 之后追加 loopback-fetch。顺序不能反：pinned assets 必须先截获静态牌表请求，loopback 包装只处理 loopback URL。

## 一次构造两组

```js
import { createExperimentPreload } from '../preload.mjs'

const preload = createExperimentPreload({
  loopbackFetch: new URL('./loopback-fetch.mjs', import.meta.url),
})

preload.preflightNodeOptions // 预检用
preload.authorNodeOptions    // 付费 runner 用
preload.manifest             // 顺序、pinned URL、sha256、字节数
```

## 规则

- 两组 `NODE_OPTIONS` 必须包含同一个 `--import=<...>/pinned-assets.mjs`；付费 runner 另带 loopback-fetch，pinned 在前。
- 不要复制 `pinned-assets.mjs` 到批次目录，也不要手写 `--import` 列表。
- 静态牌表只从 `.scratch/v630_chs_all.json` 读取，sha256 `3ec8a53b8833d42a46fefad2ae166dd1b37cf15af0a64bd2aa9b4c1f385c2be5`，字节数 2,259,352。
- 快照缺失、字节数不符或 sha256 不符时，native 进程在 import 阶段退出；不回退网络。
- 同一 host 的其它 URL 抛 `PINNED_ASSETS_FETCH_FORBIDDEN`；只有精确的快照 URL 返回本地内容。
- 版本变化时准备新的快照文件与 sha，更新 `pinned-assets-config.mjs` 常量，或用 `EXPERIMENT_PINNED_ASSETS_*` 覆盖。不允许直接联网取静态牌表。
- 接入后跑 `node --test packages/gi-agent/scripts/experiment-transport/preload-parity.test.mjs`，确认预检与付费 runner 的 pinned 读数一致。
