// SPDX-License-Identifier: AGPL-3.0-or-later
//
// NODE_OPTIONS 的 --import 入口：安装静态牌表固定快照，并重新导出配置。
// 安装失败（文件缺失、字节数或 sha256 不符）会让 native 进程在启动阶段退出，不会联网回退。

import { installPinnedAssets } from './pinned-assets-config.mjs'
export * from './pinned-assets-config.mjs'

installPinnedAssets()
