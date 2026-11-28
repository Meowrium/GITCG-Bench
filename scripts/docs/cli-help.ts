// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * `docs/cli-help.md` 生成器（P3 生成化）。
 *
 * 内容全部机械生成，来源固定三处：
 *   1. `scripts/docs/cli-help-routes.json` 的 `heading` + `rows` —— 路由表唯一真源，逐字输出，
 *      生成器不再从任何 Markdown 取表、也不做链接目标或锚点的二次规范化（该 JSON 里存的就是最终形态）。
 *   2. `packages/gi-agent/package.json` 的 `scripts` —— 凡值为 `gnx <path>` 者入命令名册。
 *   3. 命令自身源文件**代码区**（`//` 与 `/* *\/` 注释不计）里的两类**机器可读旗标源**：
 *      `const KNOWN*FLAGS … = new Set([ … ])` 初始化器内的字符串字面量；含 `--` 的 usage 字符串字面量
 *      （`+` 拼接串、纯字符串字面量数组、含 `${}` 插值的模板串都算「一条」，插值按原文文本计入、不求值）。
 *      两者皆无 ⇒ 如实标注「无机器可读旗标源」。
 *      旗标**不推断、不补全**：共享模块里的旗标定义不属于任何命令的源文件，只记入排除清单说明。
 *
 * 真源为什么不放在子树的指令文档里：那张表会被改写成一行指向本文件的链接，真源必须在改写后依然存在，
 * 因此迁到机器可读的数据文件（`scripts/docs/cli-help-routes.json`）。
 *
 * 用法：
 *   pnpm exec gnx scripts/docs/cli-help.ts --write          写盘
 *   pnpm exec gnx scripts/docs/cli-help.ts --check          与磁盘逐字节比对（不一致 ⇒ 退出码 1）
 *   pnpm exec gnx scripts/docs/cli-help.ts                  只打印到 stdout
 *   --root <dir>                                            指定仓根（负向测试用；默认脚本所在仓根）
 *
 * 该模块同时被 `scripts/docs/check.ts` 的 `verify-cli-help-freshness` 同进程调用（只导出纯函数，
 * 不产生副作用：入口有 isMainModule 守卫）。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_ROOT = resolve(HERE, "..", "..")

const CLI_HELP_PATH = "docs/cli-help.md"
const ROUTE_TABLE_PATH = "scripts/docs/cli-help-routes.json"
const PACKAGE_JSON_PATH = "packages/gi-agent/package.json"
const CONTRACT_PATH = "docs/contracts/gi-agent-cli.md"
const GENERATED_NOTICE =
  "<!-- 本文件由 scripts/docs/cli-help.ts 生成，请勿手改；重生成：pnpm exec gnx scripts/docs/cli-help.ts --write -->"

export interface CliHelpOptions {
  root?: string
}

interface CommandEntry {
  command: string
  scriptPath: string
}

interface FlagSource {
  type: "KNOWN 集" | "usage 字面量" | "usage 字面量（模块内其它文件）"
  detail: string
  flags: string[]
}

// ------------------------------------------------------------------ 抽取工具

function readIfExists(absolute: string): string | undefined {
  return existsSync(absolute) ? readFileSync(absolute, "utf8") : undefined
}

/** 仓内相对路径统一用 `/` 分隔。 */
function toPosix(path: string): string {
  return path.split("\\").join("/")
}

/** package.json 的 `scripts` 里所有 `gnx <path>` 命令（保持文件里的键顺序）。 */
function readCommands(root: string): CommandEntry[] {
  const raw = readIfExists(join(root, PACKAGE_JSON_PATH))
  if (raw === undefined) {
    throw new Error(`缺少 CLI 名册来源：${PACKAGE_JSON_PATH}`)
  }
  const parsed = JSON.parse(raw) as { scripts?: Record<string, string> }
  const entries: CommandEntry[] = []
  for (const [command, value] of Object.entries(parsed.scripts ?? {})) {
    if (/^gnx\s+\S/.test(value)) {
      entries.push({ command, scriptPath: `packages/gi-agent/${value.replace(/^gnx\s+/, "").trim()}` })
    }
  }
  return entries
}

/** 去掉字符串字面量的转义噪音（仅用于判断 `usage:` 与抽旗标，不做语义解析）。 */
function unescapeLiteral(body: string): string {
  return body.replace(/\\(.)/g, "$1")
}

interface LiteralSpan {
  body: string
  start: number
  end: number
}

interface Interval {
  start: number
  end: number
}

/**
 * 扫出源码里的字符串字面量（"、'、` 三种引号）与注释区间，**跳过 `//` 行注释与 `/* *\/` 块注释**。
 *
 * 注释里出现的 `--flag`（例如 `run-plan-reflect.ts` 里解释 typo 的注释写着 `--run-dirr`）不是旗标源，
 * 按行 grep 或全文本扫都会把它当成合法旗标写进生成物，因此这里按状态推进、只取代码区里的字面量。
 */
function scanLiterals(text: string): { spans: LiteralSpan[]; comments: Interval[] } {
  const spans: LiteralSpan[] = []
  const comments: Interval[] = []
  let index = 0
  while (index < text.length) {
    const char = text.charAt(index)
    const next = text.charAt(index + 1)
    if (char === "/" && next === "/") {
      const lineEnd = text.indexOf("\n", index)
      const end = lineEnd < 0 ? text.length : lineEnd + 1
      comments.push({ start: index, end })
      index = end
      continue
    }
    if (char === "/" && next === "*") {
      const blockEnd = text.indexOf("*/", index + 2)
      const end = blockEnd < 0 ? text.length : blockEnd + 2
      comments.push({ start: index, end })
      index = end
      continue
    }
    if (char === '"' || char === "'" || char === "`") {
      const quote = char
      let cursor = index + 1
      let body = ""
      while (cursor < text.length) {
        const current = text.charAt(cursor)
        if (current === "\\") {
          body += text.slice(cursor, cursor + 2)
          cursor += 2
          continue
        }
        if (current === quote) break
        body += current
        cursor += 1
      }
      spans.push({ body: unescapeLiteral(body), start: index, end: cursor + 1 })
      index = cursor + 1
      continue
    }
    index += 1
  }
  return { spans, comments }
}

/** 相邻的 `"…" + "…"` 拼接串合成一条（usage 串常这么折行拼）。 */
function mergePlusConcat(text: string, spans: LiteralSpan[]): LiteralSpan[] {
  const merged: LiteralSpan[] = []
  for (const span of spans) {
    const previous = merged[merged.length - 1]
    if (previous !== undefined && /^\s*\+\s*$/.test(text.slice(previous.end, span.start))) {
      merged[merged.length - 1] = { body: `${previous.body}${span.body}`, start: previous.start, end: span.end }
      continue
    }
    merged.push({ ...span })
  }
  return merged
}

/**
 * **纯字符串字面量数组** `[ "…", "…" ]`：方括号内除字面量外只允许逗号与空白（注释不计入内容），
 * 元素全是字面量时整组按序拼成一条。元素里出现变量、展开、函数调用或嵌套方括号 ⇒ 该层不并（不猜）。
 */
function pureStringArrayGroups(text: string, units: LiteralSpan[], comments: Interval[]): LiteralSpan[][] {
  const skips: { span: Interval, unit?: LiteralSpan }[] = [
    ...units.map((unit) => ({ span: unit, unit })),
    ...comments.map((comment) => ({ span: comment })),
  ].sort((left, right) => left.span.start - right.span.start)
  const groups: LiteralSpan[][] = []
  const stack: { units: LiteralSpan[], impure: boolean }[] = []
  let cursor = 0
  let skipIndex = 0
  while (cursor < text.length) {
    const skip = skips[skipIndex]
    if (skip !== undefined && cursor > skip.span.start) {
      skipIndex += 1
      continue
    }
    if (skip !== undefined && cursor === skip.span.start) {
      const top = stack[stack.length - 1]
      if (top !== undefined && skip.unit !== undefined) {
        top.units.push(skip.unit)
      }
      cursor = skip.span.end
      skipIndex += 1
      continue
    }
    const char = text.charAt(cursor)
    if (char === "[") {
      const top = stack[stack.length - 1]
      if (top !== undefined) {
        top.impure = true
      }
      stack.push({ units: [], impure: false })
      cursor += 1
      continue
    }
    if (char === "]") {
      const frame = stack.pop()
      if (frame !== undefined && !frame.impure && frame.units.length > 0) {
        groups.push(frame.units)
      }
      cursor += 1
      continue
    }
    const top = stack[stack.length - 1]
    if (top !== undefined && char !== "," && !/\s/.test(char)) {
      top.impure = true
    }
    cursor += 1
  }
  return groups
}

/** 数组组合并：组内单元按序（换行分隔）拼成一条，其余单元原样保留。 */
function mergeArrayGroups(units: LiteralSpan[], groups: LiteralSpan[][]): LiteralSpan[] {
  const groupOf = new Map<LiteralSpan, LiteralSpan[]>()
  for (const group of groups) {
    for (const unit of group) {
      groupOf.set(unit, group)
    }
  }
  const merged: LiteralSpan[] = []
  for (const unit of units) {
    const group = groupOf.get(unit)
    if (group === undefined) {
      merged.push(unit)
      continue
    }
    if (group[0] !== unit) {
      continue
    }
    const first = group[0] as LiteralSpan
    const last = group[group.length - 1] as LiteralSpan
    merged.push({ body: group.map((item) => item.body).join("\n"), start: first.start, end: last.end })
  }
  return merged
}

/**
 * 源码里的字符串字面量内容，把两类跨字面量的 usage 串合成一条：
 *   - 相邻的 `"…" + "…"` 拼接串；
 *   - 纯字符串字面量数组 `[ "…", "…" ]`（元素按序拼；元素非字面量则整组不并）。
 */
function stringLiterals(text: string): string[] {
  const { spans, comments } = scanLiterals(text)
  const units = mergePlusConcat(text, spans)
  const groups = pureStringArrayGroups(text, units, comments)
  return mergeArrayGroups(units, groups).map((unit) => unit.body)
}

function dedupeSorted(values: string[]): string[] {
  return [...new Set(values)].filter((value) => value !== "--").sort()
}

/** ① 入口文件里的 `const KNOWN*FLAGS … = new Set([ … ])`：取初始化器内全部字符串字面量。 */
function readKnownSet(text: string): { name: string; flags: string[] } | undefined {
  for (const match of text.matchAll(/const\s+(KNOWN[A-Z0-9_]*FLAGS)\b[^=]*=\s*new Set\(([^)]*)\)/g)) {
    const body = match[2] ?? ""
    const flags = dedupeSorted(
      [...body.matchAll(/"([^"]*)"/g)].map((item) => item[1] ?? "").filter((item) => item.startsWith("--")),
    )
    if (flags.length > 0) {
      return { name: match[1] ?? "", flags }
    }
  }
  return undefined
}

/** usage 串的识别口径：本仓实际写法是 `Usage:` / `usage:`（大小写不敏感）与 `用法：`/`用法:`。 */
function isUsageLiteral(body: string): boolean {
  return /usage:/i.test(body) || /用法[:：]/.test(body)
}

/**
 * ② / ③ 旗标抽取：只认**字符串字面量**（含拼接串）里含 `--` 的 usage 串，再抽 `--[a-z0-9-]+`。
 * 传了 `command` 时要求字面量文本里出现该命令名（跨文件归属的唯一判据，防止同目录命令互相串）。
 */
function usageFlags(text: string, command?: string): string[] {
  const lits = stringLiterals(text).filter((body) => isUsageLiteral(body) && body.includes("--"))
  const relevant = command === undefined ? lits : lits.filter((body) => body.includes(command))
  if (relevant.length === 0) {
    return []
  }
  return dedupeSorted(relevant.flatMap((body) => body.match(/--[a-z0-9-]+/g) ?? []))
}

/** 入口文件是否有 usage 串（不论是否抽得出具体旗标）。 */
function hasUsageLiteral(text: string): boolean {
  return stringLiterals(text).some((body) => isUsageLiteral(body) && body.includes("--"))
}

/** 目录内的 `.ts` 文件（不递归），用于 ③ 的「模块内其它文件」。 */
function listTsFiles(root: string, dir: string): string[] {
  const absolute = join(root, dir)
  if (!existsSync(absolute)) {
    return []
  }
  return readdirSync(absolute)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => `${dir}/${name}`)
    .sort()
}

/** ③ 向上走的目录层数上限（含入口文件所在目录），且不得越过 `packages/gi-agent/src/`。 */
const UPWARD_DIR_LEVELS = 3
const SEARCH_BOUNDARY = "packages/gi-agent/src"

/** ③ 模块内其它文件：从入口目录逐级向上（有界），只认**文本里点名本命令**的 usage 串。 */
function searchModuleUsage(root: string, scriptPath: string, command: string): { file: string; flags: string[] } | undefined {
  let dir = dirname(scriptPath)
  for (let level = 0; level < UPWARD_DIR_LEVELS; level += 1) {
    if (!dir.startsWith(SEARCH_BOUNDARY)) {
      return undefined
    }
    for (const candidate of listTsFiles(root, dir)) {
      if (candidate === scriptPath) continue
      const text = readIfExists(join(root, candidate))
      if (text === undefined) continue
      const flags = usageFlags(text, command)
      if (flags.length > 0 || (hasUsageLiteral(text) && stringLiterals(text).some((body) => isUsageLiteral(body) && body.includes(command)))) {
        return { file: candidate, flags }
      }
    }
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
  return undefined
}

/** 机器可读旗标源：① KNOWN 集 → ② 入口 usage 串 → ③ 模块内其它文件（点名本命令）→ ④ 无。 */
function readFlagSource(root: string, scriptPath: string, command: string): FlagSource | undefined {
  const text = readIfExists(join(root, scriptPath))
  if (text !== undefined) {
    const known = readKnownSet(text)
    if (known !== undefined) {
      return { type: "KNOWN 集", detail: known.name, flags: known.flags }
    }
    if (hasUsageLiteral(text)) {
      const flags = usageFlags(text)
      return { type: "usage 字面量", detail: flags.length > 0 ? "usage: 串内联旗标" : "usage: 串未列出具体旗标", flags }
    }
  }
  const module = searchModuleUsage(root, scriptPath, command)
  if (module !== undefined) {
    return {
      type: "usage 字面量（模块内其它文件）",
      detail: module.file.split("/").pop() ?? module.file,
      flags: module.flags,
    }
  }
  return undefined
}

/**
 * 源文件**代码区**里是否出现过任何 `--flag` 字面量（用于把无机器可读旗标源的命令区分成「代码区不含
 * `--flag` 字面量」与「代码区含 `--flag` 字面量但无结构化源」两类，与生成物同一措辞）。
 * 复用 `scanLiterals` 扫出的注释区间：注释里的 `--flag`（如 `battle-agent.ts` 的 JSDoc usage 行）不是旗标源，
 * 全文本扫会把它算成命中，让分类随注释编辑漂移。
 */
function hasAnyFlagLiteral(root: string, scriptPath: string): boolean {
  const text = readIfExists(join(root, scriptPath))
  if (text === undefined) {
    return false
  }
  const { comments } = scanLiterals(text)
  for (const match of text.matchAll(/--[a-z0-9-]+/g)) {
    const start = match.index
    if (!comments.some((comment) => start >= comment.start && start < comment.end)) {
      return true
    }
  }
  return false
}

// ------------------------------------------------------------ 契约标题与锚点

/** GitHub 风格标题 slug（保留 Unicode 字母数字，空格转连字符，其他标点丢弃），重复标题加 -1/-2。 */
function headingSlugs(markdown: string): string[] {
  const seen = new Map<string, number>()
  const slugs: string[] = []
  for (const line of markdown.split(/\r?\n/)) {
    if (!/^## /.test(line)) continue
    const text = line.slice(3).trim()
    const base = text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, "")
      .trim()
      .replace(/\s+/g, "-")
    const count = seen.get(base) ?? 0
    seen.set(base, count + 1)
    slugs.push(count === 0 ? base : `${base}-${count}`)
  }
  return slugs
}

function headingTexts(markdown: string): string[] {
  return markdown
    .split(/\r?\n/)
    .filter((line) => /^## /.test(line))
    .map((line) => line.slice(3).trim())
}

// ------------------------------------------------------------------ 路由表真源

interface RouteTable {
  heading: string
  lines: string[]
}

/**
 * 路由表逐字读取 `scripts/docs/cli-help-routes.json`（`heading` + `rows`）。
 * 该 JSON 里的行就是最终形态：链接目标相对本文件、失效锚点已按契约实际标题固化，故此处**不再规范化**。
 */
function readRouteTable(root: string): RouteTable {
  const raw = readIfExists(join(root, ROUTE_TABLE_PATH))
  if (raw === undefined) {
    throw new Error(`缺少路由表真源：${ROUTE_TABLE_PATH}`)
  }
  const parsed = JSON.parse(raw) as { heading?: unknown, rows?: unknown }
  const rows = parsed.rows
  if (typeof parsed.heading !== "string" || parsed.heading.length === 0) {
    throw new Error(`${ROUTE_TABLE_PATH} 缺少 heading`)
  }
  if (!Array.isArray(rows) || rows.length === 0 || !rows.every((row): row is string => typeof row === "string")) {
    throw new Error(`${ROUTE_TABLE_PATH} 的 rows 必须是非空字符串数组`)
  }
  return { heading: parsed.heading, lines: rows }
}

// ---------------------------------------------------------------------- 渲染

function contractSlugFor(command: string, texts: string[], slugs: string[]): string | undefined {
  const exact = texts.findIndex((text) => text === command)
  if (exact >= 0) {
    return slugs[exact]
  }
  const prefix = `${command.split(":")[0] ?? ""}:{`
  const composite = texts.findIndex((text) => text.startsWith(prefix))
  return composite >= 0 ? slugs[composite] : undefined
}

function renderRoster(
  root: string,
  commands: CommandEntry[],
  contractText: string,
): string[] {
  const texts = headingTexts(contractText)
  const slugs = headingSlugs(contractText)
  const rows = commands.map(({ command, scriptPath }) => {
    const exists = existsSync(join(root, scriptPath))
    const sourceCell = exists ? `[${scriptPath}](${relative("docs", scriptPath).split("\\").join("/")})` : `\`${scriptPath}\`（文件不存在）`
    const slug = contractSlugFor(command, texts, slugs)
    const contractCell = slug === undefined ? "—" : `[契约节](contracts/gi-agent-cli.md#${slug})`
    return `| \`${command}\` | \`pnpm run ${command}\` | ${sourceCell} | ${contractCell} |`
  })
  return rows
}

function renderFlags(
  root: string,
  commands: CommandEntry[],
): { rows: string[], purePositional: string[], unstructured: string[] } {
  const rows: string[] = []
  const purePositional: string[] = []
  const unstructured: string[] = []
  for (const { command, scriptPath } of commands) {
    const source = readFlagSource(root, scriptPath, command)
    if (source === undefined) {
      if (hasAnyFlagLiteral(root, scriptPath)) {
        unstructured.push(command)
      } else {
        purePositional.push(command)
      }
      continue
    }
    const flags = source.flags.length > 0 ? source.flags.map((flag) => `\`${flag}\``).join(" ") : "（未列出具体旗标）"
    const detail = source.type === "KNOWN 集" ? `${source.type}（\`${source.detail}\`）` : `${source.type}（\`${source.detail}\`）`
    rows.push(`| \`${command}\` | ${detail} | ${flags} |`)
  }
  return { rows, purePositional, unstructured }
}

interface CliHelpModel {
  commands: CommandEntry[]
  route: RouteTable
  roster: string[]
  flagRows: string[]
  purePositional: string[]
  unstructured: string[]
}

export interface CliHelpStats {
  commands: number
  routeRows: number
  knownSources: number
  usageSources: number
  moduleSources: number
  noStructuredSource: number
  purePositional: number
  unstructured: number
  anchorRecomputed: string[]
  anchorUnresolved: string[]
}

function buildModel(root: string): CliHelpModel {
  const contract = readIfExists(join(root, CONTRACT_PATH))
  if (contract === undefined) {
    throw new Error(`缺少契约文档：${CONTRACT_PATH}`)
  }
  const commands = readCommands(root)
  const route = readRouteTable(root)
  const roster = renderRoster(root, commands, contract)
  const flags = renderFlags(root, commands)
  return {
    commands,
    route,
    roster,
    flagRows: flags.rows,
    purePositional: flags.purePositional,
    unstructured: flags.unstructured,
  }
}

export function collectCliHelpStats(options: CliHelpOptions = {}): CliHelpStats {
  const root = options.root === undefined ? DEFAULT_ROOT : resolve(options.root)
  const model = buildModel(root)
  const known = model.flagRows.filter((row) => row.includes("KNOWN 集")).length
  const module = model.flagRows.filter((row) => row.includes("模块内其它文件")).length
  const usage = model.flagRows.length - known - module
  return {
    commands: model.commands.length,
    routeRows: model.route.lines.length,
    knownSources: known,
    usageSources: usage,
    moduleSources: module,
    noStructuredSource: model.purePositional.length + model.unstructured.length,
    purePositional: model.purePositional.length,
    unstructured: model.unstructured.length,
    // 路由表真源里存的就是最终形态，生成器不理解析/不改写锚点，故两项恒为空。
    anchorRecomputed: [],
    anchorUnresolved: [],
  }
}

function renderModel(model: CliHelpModel): string {
  const lines: string[] = []
  lines.push("# gi-agent CLI 名册")
  lines.push("")
  lines.push(
    `本文件按 \`${PACKAGE_JSON_PATH}\` 的 \`gnx\` 脚本、命令源文件里的机器可读旗标源、以及 \`${ROUTE_TABLE_PATH}\` 的路由表机械生成；无机器可读旗标源的命令不推断旗标。`,
  )
  lines.push("")
  lines.push(GENERATED_NOTICE)
  lines.push("")
  lines.push(model.route.heading)
  lines.push("")
  lines.push(
    `路由表逐字输出自 \`${ROUTE_TABLE_PATH}\` 的 \`rows\`（该文件里存的就是最终形态：链接目标相对本文件、失效锚点已按契约实际标题固化），生成器不再规范化、表内文字与行序未改。`,
  )
  lines.push("")
  lines.push(...model.route.lines)
  lines.push("")
  lines.push("## 命令名册")
  lines.push("")
  lines.push(
    `来自 \`${PACKAGE_JSON_PATH}\` 的 \`scripts\`：值为 \`gnx <path>\` 者一行，共 ${model.commands.length} 条。`,
  )
  lines.push("")
  lines.push("| 命令 | npm 调用 | 源文件 | 契约 |")
  lines.push("|---|---|---|---|")
  lines.push(...model.roster)
  lines.push("")
  lines.push("## 旗标（机器可读源）")
  lines.push("")
  lines.push(
    "抽取规则（旗标一律只从**代码区**的字符串字面量里取，`//` 与 `/* */` 注释不算）：① 入口文件的 `const KNOWN*FLAGS … = new Set([ … ])` 初始化器；② 入口文件的 usage 串（`Usage:` / `usage:` 大小写不敏感，或 `用法：`/`用法:`；**串体必须含 `--`** 才算源；相邻 `\"…\" + \"…\"` 拼接串、纯字符串字面量数组 `[ \"…\", \"…\" ]`、含 `${}` 插值的模板串三者同等对待，前两者各视为一条、模板串的插值表达式按原文文本计入而不求值）按 `--[a-z0-9-]+` 抽取；③ 前两级皆无时，从入口目录逐级向上（最多三层、不越过 `packages/gi-agent/src/`）找 usage 串，且**字面量文本必须点名本命令**才归属；④ ①②③ 皆无 = 无机器可读旗标源，不列旗标。一律排除裸 `--`。",
  )
  lines.push("")
  if (model.flagRows.length > 0) {
    lines.push("| 命令 | 来源类型 | 旗标 |")
    lines.push("|---|---|---|")
    lines.push(...model.flagRows)
  } else {
    lines.push("（当前没有任何命令具备机器可读旗标源）")
  }
  lines.push("")
  lines.push("### 无机器可读旗标源")
  lines.push("")
  lines.push(
    `代码区不含 \`--flag\` 字面量（注释里的不计，共 ${model.purePositional.length} 个）：${model.purePositional
      .map((cmd) => `\`${cmd}\``)
      .join("、")}。`,
  )
  lines.push("")
  lines.push(
    `代码区含 \`--flag\` 字面量但无结构化源（共 ${model.unstructured.length} 个）：${model.unstructured
      .map((cmd) => `\`${cmd}\``)
      .join("、")}。`,
  )
  lines.push("")
  lines.push(
    "已知未覆盖范围（不推断）：`packages/gi-agent/src/runtime/plan-oneshot/batch-runner.ts` 与 `packages/gi-agent/src/runtime/plan-oneshot/cli/llm.ts` 含 usage 串，但前者点名的是 `plan:batch`（已按第三级归到该命令），后者没有点名任何命令，故不归到任何命令名下。",
  )
  lines.push("")
  return lines.join("\n")
}

export function renderCliHelp(options: CliHelpOptions = {}): string {
  const root = options.root === undefined ? DEFAULT_ROOT : resolve(options.root)
  return renderModel(buildModel(root))
}

// ------------------------------------------------------------------ 入口

function firstDifference(left: string, right: string): { line: number, expected: string, actual: string } | undefined {
  const leftLines = left.split("\n")
  const rightLines = right.split("\n")
  const max = Math.max(leftLines.length, rightLines.length)
  for (let index = 0; index < max; index += 1) {
    const a = leftLines[index] ?? "<缺行>"
    const b = rightLines[index] ?? "<缺行>"
    if (a !== b) {
      return { line: index + 1, expected: a, actual: b }
    }
  }
  return undefined
}

function isMainModule(): boolean {
  const entry = process.argv[1]
  return entry !== undefined && resolve(entry) === fileURLToPath(import.meta.url)
}

function main(): void {
  const argv = process.argv.slice(2)
  const rootIndex = argv.indexOf("--root")
  const root = rootIndex >= 0 && argv[rootIndex + 1] !== undefined ? resolve(argv[rootIndex + 1] as string) : DEFAULT_ROOT
  const mode = argv.includes("--write") ? "write" : argv.includes("--check") ? "check" : "print"
  const content = renderCliHelp({ root })
  const target = join(root, CLI_HELP_PATH)

  if (mode === "print") {
    process.stdout.write(content)
    return
  }
  if (mode === "write") {
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content, "utf8")
    console.log(`written: ${toPosix(relative(DEFAULT_ROOT, target) || target)}`)
    return
  }
  if (!existsSync(target)) {
    console.error(`FAIL cli-help: 生成物缺失 ${CLI_HELP_PATH}，请跑 pnpm exec gnx scripts/docs/cli-help.ts --write`)
    process.exit(1)
  }
  const onDisk = readFileSync(target, "utf8")
  if (onDisk === content) {
    console.log("cli-help: 与源码一致")
    return
  }
  const diff = firstDifference(content, onDisk)
  console.error("FAIL cli-help: 生成物与源码不一致，请跑 pnpm exec gnx scripts/docs/cli-help.ts --write")
  if (diff !== undefined) {
    console.error(`  首个差异行 ${diff.line}`)
    console.error(`  期望: ${diff.expected}`)
    console.error(`  实际: ${diff.actual}`)
  }
  process.exit(1)
}

if (isMainModule()) {
  main()
}
