// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * 文档门禁执行体。配置 scripts/docs-gates.json，篇幅预算 scripts/doc-budgets.manifest.json。
 *
 * 机械门禁，逐条打印 PASS/FAIL，任一 FAIL ⇒ exit 1：
 *   verify-agents-fingerprint     常驻指令层禁日期戳 / 禁「实测」/ 禁节号引用 / 禁 output/ 路径（prose-only）
 *   verify-doc-shape              「最大节计量词 / 标题数」：超阈值的文件冻结现状、禁止增长
 *   verify-doc-budgets            预算清单：超限与缺失都拒；pending 项按 ceiling 冻结
 *   verify-md-links               相对链接必须可解析（大小写敏感，与 Linux CI 一致）
 *   verify-repository-references  只禁「指向本仓」的机器绝对路径（盘符 `/`、盘符 `\`、`/home|/Users|/mnt/` 前缀），全文扫描
 *   verify-md-eol                 行尾按 **git 存储形态** 判定（与 git add 一致）+ 恰好一个结尾换行
 *   verify-md-wrap                一个段落一个物理行；按 frozen 逐文件冻结存量违规数（ratchet）
 *   verify-inline-code-paths      行内 code span 里的仓内 `.md` 路径必须可解析（目录相对优先、仓库根兜底）；
 *                                 按 frozen 逐文件冻结存量违规数（ratchet），排除记录层
 *   verify-wikilinks              Obsidian `[[wikilink]]` 只允许出现在 vault（`packages/gitcg-theory/**`）内且必须
 *                                 可解析（basename 或目录相对/vault 根相对）；vault 外出现即红；vault 内按 frozen 冻结
 *   verify-alias                  别名文件（CLAUDE.md）不得承载独立内容（不得出现 H2）
 *   verify-doc-languages          只维护中英双语：禁非中英语言后缀文档 + 语言切换行恰 2 项且目标存在
 *   verify-terminology-first-occurrence  术语表「首次出现」列：指向在取池内、非自指、逐字含该行术语形态、列数齐整（防退化，不判语义）
 *   verify-terminology              禁用别名不出现在受治理 md：禁用集 = 主表「不要译作」列 + 改写旧措辞快照；存量按 别名×文件 冻结（ratchet）
 *   verify-records-format           记录层：路径两轴封闭集、首三行（Agent Note / Status 与目录一致）、implemented 必含 Alternatives considered（archived 封印层不判）
 *
 * 用法：
 *   pnpm exec gnx scripts/docs/check.ts              跑门禁
 *   pnpm exec gnx scripts/docs/check.ts --list       只打印实测值（不判红），尾部附 frozen 候选 JSON
 *   pnpm exec gnx scripts/docs/check.ts --emit-config 打印整份 docs-gates.json（frozen 用当前实测值刷新）
 *
 * 契约（改动前先读这段）：
 * - 文件枚举 = `git ls-files -z --cached --others --exclude-standard`：tracked ∪ 未跟踪且未被 ignore。
 *   未跟踪文档不进 glob 会逃逸门禁，因此所有 glob 门禁共用同一份文件全集。枚举不到就报错退出（exit 2）。
 * - 行尾判定 = **git 存储形态**，逐文件无状态查询 `git hash-object --path=<p>` + 读 blob 是否含 CR，
 *   与 `git add` 的过滤器完全一致。索引 `i/` 会把「工作树已改好、只差 add」的文件误报；工作树会把
 *   `core.autocrlf=true` 的检出产物（几百个 CRLF）误报；两者都不可用。**不用临时索引**：临时索引依赖
 *   索引状态，某个 tracked 文件被删除时会 `fatal: pathspec … did not match` 让整条门禁崩掉。
 *   单文件 git 失败只记「不可判定」入报告，绝不判红、绝不崩。
 * - 文件全集 = tracked ∪ 未跟踪未 ignore，再按工作树存在性过滤；tracked 但已删除的文件单独计数入报告
 *   （不参与内容判定，避免读空路径或喂出 fatal）。未跟踪文件照常参与全部判定（D-P1-7）。
 * - 内容扫描：fingerprint / links / wrap / wikilinks 是 prose-only（剔除围栏代码块与行内 code），文档里以行内
 *   code 举例说明规则不会自我举报；inline-code-paths 反向：只扫行内 code span（围栏块里的示例路径与散文都不判）；
 *   references 扫全文（机器绝对路径主要藏在代码块里），安全性由「只对路径后缀
 *   能在本仓解析到的命中判红」保证，仓外资产路径（NAS、外部权重目录、用户目录）不判红。
 * - 计量词 = ASCII 词数 + 中文字符数 / 2.65（与 doc-budgets.manifest.json 的 unit 一致）。
 * - 只用 Node 内置模块，不引入任何依赖。
 */

import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import type { Dirent } from "node:fs"
import { basename, dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { collectCliHelpStats, renderCliHelp } from "./cli-help.ts"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, "..", "..")
const CONFIG_PATH = join(ROOT, "scripts", "docs-gates.json")
const LIST_MODE = process.argv.includes("--list")
const EMIT_CONFIG = process.argv.includes("--emit-config")

const EFFECTIVE_DIVISOR = 2.65
const CJK_CHAR = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/
const ASCII_WORD = /[A-Za-z0-9_][A-Za-z0-9_'.-]*/g
const H2_LINE = /^## /
const H3PLUS_LINE = /^#{3,} /
const FENCE_LINE = /^\s*(`{3,}|~{3,})/
const INLINE_CODE = /`[^`]*`/g
const EPSILON = 1e-9
const DETAIL_CAP = 20

interface ForbidRule {
  id: string
  pattern: string
  why: string
}

interface ExemptRule {
  path: string
  reason: string
  removedBy?: string
}

interface GatesConfig {
  fingerprint: {
    scan: string
    files: string[]
    forbid: ForbidRule[]
    exempt: ExemptRule[]
  }
  alias: { path: string; noH2: boolean; why: string }
  shape: {
    globs: string[]
    thresholds: { maxSectionEff: number; maxH2: number }
    frozen: Record<string, { maxSectionEff: number; h2: number }>
    entryHops?: { entry: string; globs: string[]; maxHops: number; why?: string }
  }
  scan: { globs: string[]; exclude: ExemptRule[] }
  references: { forbid: ForbidRule[]; exclude?: ExemptRule[] }
  eol?: { exclude?: ExemptRule[] }
  wrap: { frozen: Record<string, number> }
  inlineCodePaths?: {
    why?: string
    globs: string[]
    exclude?: ExemptRule[]
    frozen: Record<string, number>
  }
  wikilinks?: {
    why?: string
    vault: string
    exclude?: ExemptRule[]
    frozen: Record<string, number>
  }
  languages?: {
    allowed: string[]
    forbidSuffixes: string[]
    exclude: ExemptRule[]
    switchItems: number
  }
  cliHelp?: {
    path: string
    packageJson: string
    scriptPrefix: string
    routeSource: string
    contract: string
    knownFlagsRule: string
    usageFlagsRule: string
    exclude: ExemptRule[]
  }
  terminology?: {
    why?: string
    tables: {
      path: string
      label: string
      columns: number
      termColumn: number
      pointerColumn: number
    }[]
    aliases?: {
      why?: string
      exclude: ExemptRule[]
      allow?: { alias: string; pattern: string; why: string }[]
      legacyAliases: { value: string; reason: string }[]
      frozen: Record<string, Record<string, number>>
    }
  }
  recordsFormat?: {
    why?: string
    globs: string[]
    exclude: ExemptRule[]
    lifecycles: string[]
    classes: string[]
  }
  budgets: { manifest: string }
}

interface PendingBudget {
  ceiling: number
  target: number
  removedBy: string
  reason: string
}

interface BudgetManifest {
  unit: string
  scope?: string
  files: Record<string, number>
  globs: Record<string, number>
  exempt: string[]
  pending?: Record<string, PendingBudget>
  _exceptions?: unknown[]
}

interface ShapeMeasurement {
  maxSectionEff: number
  maxSectionTitle: string
  h2: number
  sections: { title: string; eff: number }[]
}

interface Context {
  tracked: string[]
  untracked: string[]
  allFiles: string[]
  missingFiles: string[]
  mdFiles: string[]
  linkScope: string[]
  refScope: string[]
  eolScope: string[]
  langScope: string[]
  caseCache: Map<string, Set<string>>
}

function fail(message: string): never {
  console.error(`FAIL ${message}`)
  process.exit(2)
}

function readJson<T>(absolute: string, label: string): T {
  if (!existsSync(absolute)) {
    fail(`未找到${label}：${absolute}`)
  }
  try {
    return JSON.parse(readFileSync(absolute, "utf8")) as T
  } catch (error) {
    fail(`${label}解析失败 ${absolute}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function readConfig(): GatesConfig {
  return readJson<GatesConfig>(CONFIG_PATH, "门禁配置")
}

function git(args: string[]): string {
  try {
    return execFileSync("git", args, {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    })
  } catch (error) {
    fail(
      `git 不可用：\`git ${args.join(" ")}\` 执行失败（cwd=${ROOT}）：${
        error instanceof Error ? error.message : String(error)
      }`,
    )
  }
}

function splitZ(raw: string): string[] {
  return raw.split("\0").filter((entry) => entry.length > 0)
}

/**
 * git 实际会存进仓库的行尾形态（= `git add` 之后 blob 的行尾）。批量、无状态：
 *
 * 绝不能读索引 `i/`（会把「工作树已改好、只差 git add」的文件误报），也不能读工作树
 * （本仓 core.autocrlf=true，工作树 CRLF 只是检出产物）。
 * 做法：`git hash-object --stdin-paths` 一次进程算出全部嫌疑文件的存储 blob sha
 * （逐路径应用与 `git add` 完全一致的过滤器，已实测与逐文件 `--path=` 逐字节一致），
 * 再经一次 `git cat-file --batch` 读 blob 是否含 CR。**不使用临时索引**：临时索引依赖
 * 索引状态，某个 tracked 文件被删除时会 `fatal: pathspec … did not match` 让整条门禁崩掉。
 * 单文件失败只记「不可判定」入报告，绝不判红、绝不崩。
 *
 * 快筛：工作树字节不含 `\r` 时不可能被存成含 CR（行尾过滤器只删 CR、不造 CR，本仓无自定义 clean
 * 过滤器）⇒ 直接通过，不进嫌疑名单。
 */
function batchStoredHasCr(files: string[]): Map<string, boolean | undefined> {
  const verdict = new Map<string, boolean | undefined>()
  const suspects: { file: string; buffer: Buffer }[] = []
  for (const file of files) {
    let buffer: Buffer
    try {
      buffer = readFileSync(join(ROOT, file))
    } catch {
      verdict.set(file, undefined)
      continue
    }
    if (!buffer.includes(0x0d)) {
      verdict.set(file, false)
    } else {
      suspects.push({ file, buffer })
    }
  }
  if (suspects.length === 0) {
    return verdict
  }
  let hashes: string[] = []
  try {
    hashes = execFileSync("git", ["hash-object", "-w", "--stdin-paths"], {
      cwd: ROOT,
      encoding: "utf8",
      input: suspects.map((suspect) => suspect.file).join("\n") + "\n",
      maxBuffer: 256 * 1024 * 1024,
    })
      .split("\n")
      .filter((line) => line.length > 0)
  } catch {
    for (const suspect of suspects) verdict.set(suspect.file, undefined)
    return verdict
  }
  if (hashes.length !== suspects.length) {
    for (const suspect of suspects) verdict.set(suspect.file, undefined)
    return verdict
  }
  let batchOut: Buffer
  try {
    batchOut = execFileSync("git", ["cat-file", "--batch"], {
      cwd: ROOT,
      input: Buffer.from(hashes.join("\n") + "\n"),
      maxBuffer: 1024 * 1024 * 1024,
    })
  } catch {
    for (const suspect of suspects) verdict.set(suspect.file, undefined)
    return verdict
  }
  // --batch 输出：`<sha> blob <size>\n<content>\n` 逐块
  let offset = 0
  for (let index = 0; index < suspects.length; index += 1) {
    const headerEnd = batchOut.indexOf(0x0a, offset)
    const header = batchOut.subarray(offset, headerEnd).toString("utf8")
    const sizeMatch = / blob (\d+)$/.exec(header)
    if (sizeMatch === null) {
      verdict.set(suspects[index]?.file ?? "", undefined)
      // 无法定位下一块：其余一律不可判定
      for (let rest = index + 1; rest < suspects.length; rest += 1) {
        verdict.set(suspects[rest]?.file ?? "", undefined)
      }
      break
    }
    const size = Number(sizeMatch[1])
    const content = batchOut.subarray(headerEnd + 1, headerEnd + 1 + size)
    verdict.set(suspects[index]?.file ?? "", content.includes(0x0d))
    offset = headerEnd + 1 + size + 1
  }
  return verdict
}

function buildContext(config: GatesConfig): Context {
  const tracked = splitZ(git(["ls-files", "-z"]))
  const untracked = splitZ(git(["ls-files", "-z", "--others", "--exclude-standard"]))
  const union = [...new Set([...tracked, ...untracked])].sort()
  // 只对工作树里真实存在的文件判内容：tracked 但已删除的文件仍在 `git ls-files` 里，
  // 读它会抛异常、喂给 git 会让 pathspec 报 fatal —— 一律跳过并单独记入报告。
  const allFiles = union.filter((file) => existsSync(join(ROOT, file)))
  const missingFiles = union.filter((file) => !existsSync(join(ROOT, file)))
  const mdFiles = allFiles.filter((file) => /\.md$/i.test(file))
  const globScope = expandGlobs(config.scan?.globs ?? ["**/*.md"], allFiles)
  const applyExclude = (scope: string[], exclude: ExemptRule[] | undefined): string[] => {
    const matchers = (exclude ?? []).map((rule) => globToRegExp(rule.path))
    return scope.filter((file) => !matchers.some((matcher) => matcher.test(file)))
  }
  return {
    tracked,
    untracked,
    allFiles,
    missingFiles,
    mdFiles,
    linkScope: applyExclude(globScope, config.scan?.exclude),
    refScope: applyExclude(globScope, config.references?.exclude ?? config.scan?.exclude),
    eolScope: applyExclude(mdFiles, config.eol?.exclude),
    langScope: applyExclude(allFiles, config.languages?.exclude),
    caseCache: new Map<string, Set<string>>(),
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** 支持 `**`（跨目录）与 `*`（单层）与 `?`（单字符）的最小 glob。 */
function globToRegExp(glob: string): RegExp {
  let source = ""
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob.charAt(index)
    if (char === "*") {
      if (glob.charAt(index + 1) === "*") {
        index += 1
        if (glob.charAt(index + 1) === "/") {
          index += 1
          source += "(?:.*/)?"
        } else {
          source += ".*"
        }
      } else {
        source += "[^/]*"
      }
    } else if (char === "?") {
      source += "[^/]"
    } else {
      source += escapeRegExp(char)
    }
  }
  return new RegExp(`^${source}$`)
}

function expandGlobs(globs: string[], candidates: string[]): string[] {
  const matchers = globs.map((glob) => globToRegExp(glob))
  const matched = new Set<string>()
  for (const candidate of candidates) {
    if (matchers.some((matcher) => matcher.test(candidate))) {
      matched.add(candidate)
    }
  }
  return [...matched].sort()
}

function matchesAny(patterns: string[], candidate: string): boolean {
  return patterns.some((pattern) => globToRegExp(pattern).test(candidate))
}

function globCoverageNotes(globs: string[], candidates: string[]): string[] {
  const notes: string[] = []
  for (const glob of globs) {
    if ((glob.includes("*") || glob.includes("?")) && expandGlobs([glob], candidates).length === 0) {
      notes.push(`模式 ${glob} 未匹配任何文件`)
    }
  }
  return notes
}

function sortRecord<T>(record: Record<string, T>): Record<string, T> {
  const sorted: Record<string, T> = {}
  for (const key of Object.keys(record).sort()) {
    sorted[key] = record[key] as T
  }
  return sorted
}

function countCjk(text: string): number {
  let count = 0
  for (const char of text) {
    if (CJK_CHAR.test(char)) {
      count += 1
    }
  }
  return count
}

function effectiveWords(text: string): number {
  const asciiWords = text.match(ASCII_WORD)?.length ?? 0
  return asciiWords + countCjk(text) / EFFECTIVE_DIVISOR
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

/** 行级视图：围栏代码块内整行置空；YAML front matter 整段置空。行号保持不变。 */
function fencedLines(text: string): string[] {
  const lines = text.split(/\r?\n/)
  const output: string[] = []
  let inFence = false
  let inFrontMatter = (lines[0] ?? "").trim() === "---"
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ""
    if (inFrontMatter) {
      output.push("")
      if (index > 0 && line.trim() === "---") {
        inFrontMatter = false
      }
      continue
    }
    if (FENCE_LINE.test(line)) {
      inFence = !inFence
      output.push("")
      continue
    }
    output.push(inFence ? "" : line)
  }
  return output
}

/** prose-only：在围栏块之外再剥掉行内 code。 */
function proseOnlyLines(text: string): string[] {
  return fencedLines(text).map((line) => line.replace(INLINE_CODE, " "))
}

function measureShape(text: string): ShapeMeasurement {
  let current: { title: string; body: string[] } = { title: "<preamble>", body: [] }
  const sections = [current]
  let h2 = 0
  for (const line of text.split(/\r?\n/)) {
    if (H2_LINE.test(line)) {
      h2 += 1
      current = { title: line.slice(3).trim(), body: [] }
      sections.push(current)
      continue
    }
    if (H3PLUS_LINE.test(line)) {
      h2 += 1
    }
    current.body.push(line)
  }
  const perSection: { title: string; eff: number }[] = []
  let maxSectionEff = 0
  let maxSectionTitle = "<preamble>"
  for (const section of sections) {
    const eff = effectiveWords(section.body.join("\n"))
    perSection.push({ title: section.title, eff: round1(eff) })
    if (eff > maxSectionEff) {
      maxSectionEff = eff
      maxSectionTitle = section.title
    }
  }
  return { maxSectionEff: round1(maxSectionEff), maxSectionTitle, h2, sections: perSection }
}

function isProseLine(line: string): boolean {
  const trimmed = line.trim()
  if (trimmed.length === 0) return false
  if (/^#{1,6}(\s|$)/.test(trimmed)) return false
  if (/^([-*+]|\d+[.)])(\s|$)/.test(trimmed)) return false
  if (trimmed.startsWith("|")) return false
  if (trimmed.startsWith(">")) return false
  if (/^<\/?[A-Za-z!/]/.test(trimmed)) return false
  if (/^(`{3,}|~{3,})/.test(trimmed)) return false
  if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) return false
  if (/^\[[^\]]+\]:/.test(trimmed)) return false
  if (/^={2,}$/.test(trimmed) || /^-{2,}$/.test(trimmed)) return false
  if (/^\s{4,}/.test(line)) return false
  return true
}

/** R38：一个段落一个物理行。violations = 跨 ≥2 个物理行的段落数。prose-only（D-P1-8）。 */
function wrapViolations(text: string): number {
  let violations = 0
  let run = 0
  for (const line of proseOnlyLines(text)) {
    if (isProseLine(line)) {
      run += 1
      continue
    }
    if (run >= 2) {
      violations += 1
    }
    run = 0
  }
  return run >= 2 ? violations + 1 : violations
}

/** 大小写敏感的路径存在性（Windows 上 existsSync 大小写不敏感，会放过 CI 才会炸的链接）。 */
function existsExact(relPath: string, cache: Map<string, Set<string>>): boolean {
  const parts = relPath.split("/").filter((part) => part.length > 0 && part !== ".")
  let directory = ROOT
  for (const part of parts) {
    if (part === "..") {
      directory = dirname(directory)
      if (relative(ROOT, directory).startsWith("..")) {
        return false
      }
      continue
    }
    let entries = cache.get(directory)
    if (entries === undefined) {
      try {
        entries = new Set(readdirSync(directory))
      } catch {
        entries = new Set<string>()
      }
      cache.set(directory, entries)
    }
    if (!entries.has(part)) {
      return false
    }
    directory = join(directory, part)
  }
  return true
}

function printCapped(items: string[], cap = DETAIL_CAP): void {
  for (const item of items.slice(0, cap)) {
    console.log(`  ${item}`)
  }
  if (items.length > cap) {
    console.log(`  … 还有 ${items.length - cap} 条（--list 看全量）`)
  }
}

function emitGate(name: string, passed: boolean, summary: string): boolean {
  console.log(`${passed ? "PASS" : "FAIL"} ${name}: ${summary}`)
  return passed
}

function snippet(line: string, index: number, length: number): string {
  const start = Math.max(0, index - 20)
  const end = Math.min(line.length, index + length + 20)
  const prefix = start > 0 ? "…" : ""
  const suffix = end < line.length ? "…" : ""
  return `${prefix}${line.slice(start, end).trim()}${suffix}`
}

function scanForbid(
  lines: string[],
  rule: ForbidRule,
): { line: number; index: number; match: string; text: string }[] {
  const hits: { line: number; index: number; match: string; text: string }[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ""
    const matcher = new RegExp(rule.pattern, "g")
    let match = matcher.exec(line)
    while (match !== null) {
      hits.push({
        line: index + 1,
        index: match.index,
        match: match[0],
        text: snippet(line, match.index, match[0].length),
      })
      if (match.index === matcher.lastIndex) {
        matcher.lastIndex += 1
      }
      match = matcher.exec(line)
    }
  }
  return hits
}

// ---------------------------------------------------------------- fingerprint

/**
 * 指纹规则管正文叙事，不管链接目标：记录层路径天然含日期（YYYY-MM-DD-slug），
 * 「以链接指向归属方」是 sanctioned 模式，剥掉 `](url)` 再扫。
 * 门禁与 `--list` 必须共用这一份结果，否则两边计数不一致（R8：`--list` 曾把链接目标里的
 * 日期算成 date-stamp 命中，而门禁剥掉后报 0）。
 */
function stripLinkTargets(line: string): string {
  return line.replace(/\]\(\s*<?[^)>\s]*>?(?:\s+["'][^"']*["'])?\s*\)/g, "]()")
}

/** 指纹门的扫描口径：prose-only（剔除围栏块与行内 code）之后再剥链接目标。 */
function fingerprintLines(text: string): string[] {
  return proseOnlyLines(text).map(stripLinkTargets)
}

function resolveFingerprintFiles(patterns: string[], candidates: string[]): string[] {
  const resolved = new Set<string>()
  for (const pattern of patterns) {
    if (pattern.includes("*") || pattern.includes("?")) {
      for (const file of expandGlobs([pattern], candidates)) {
        resolved.add(file)
      }
    } else {
      resolved.add(pattern)
    }
  }
  return [...resolved].sort()
}

function checkFingerprint(config: GatesConfig, context: Context): boolean {
  const { files, forbid, exempt } = config.fingerprint
  const exemptMatchers = exempt.map((rule) => globToRegExp(rule.path))
  const targets = resolveFingerprintFiles(files, context.allFiles)
  const scanned: string[] = []
  const skipped: string[] = []
  const hits: string[] = []

  for (const file of targets) {
    if (exemptMatchers.some((matcher) => matcher.test(file))) {
      skipped.push(`${file} (exempt)`)
      continue
    }
    const absolute = join(ROOT, file)
    if (!existsSync(absolute)) {
      skipped.push(`${file} (missing → skip)`)
      continue
    }
    scanned.push(file)
    // 指纹规则管正文叙事，不管链接目标：记录层路径天然含日期（YYYY-MM-DD-slug），
    // 「以链接指向归属方」是 sanctioned 模式，剥掉 `](url)` 再扫。
    const lines = fingerprintLines(readFileSync(absolute, "utf8"))
    for (const rule of forbid) {
      for (const hit of scanForbid(lines, rule)) {
        hits.push(`${file}:${hit.line}:${rule.id}: ${hit.text}`)
      }
    }
  }

  console.log(`  scan: ${config.fingerprint.scan}`)
  console.log(`  scanned: ${scanned.length > 0 ? scanned.join(", ") : "(none)"}`)
  if (skipped.length > 0) {
    console.log(`  skipped: ${skipped.join(", ")}`)
  }
  for (const note of globCoverageNotes(files, context.allFiles)) {
    console.log(`  note: ${note}`)
  }
  printCapped(hits)
  const detail =
    hits.length === 0
      ? `${scanned.length} 文件 × ${forbid.length} 规则，0 命中`
      : `${hits.length} 命中（禁词不得进入常驻指令层）`
  return emitGate("verify-agents-fingerprint", hits.length === 0, detail)
}

// ---------------------------------------------------------------------- shape

function proposeShapeFrozen(
  config: GatesConfig,
  context: Context,
): Record<string, { maxSectionEff: number; h2: number }> {
  const frozen: Record<string, { maxSectionEff: number; h2: number }> = {}
  for (const file of expandGlobs(config.shape.globs, context.allFiles)) {
    const measured = measureShape(readFileSync(join(ROOT, file), "utf8"))
    if (
      measured.maxSectionEff > config.shape.thresholds.maxSectionEff ||
      measured.h2 > config.shape.thresholds.maxH2
    ) {
      frozen[file] = { maxSectionEff: measured.maxSectionEff, h2: measured.h2 }
    }
  }
  return sortRecord(frozen)
}

function checkDocShape(config: GatesConfig, context: Context): boolean {
  const { globs, thresholds, frozen } = config.shape
  const targets = expandGlobs(globs, context.allFiles)
  const over: string[] = []
  let passed = true
  for (const note of globCoverageNotes(globs, context.allFiles)) {
    console.log(`  note: ${note}`)
  }
  for (const file of targets) {
    const measured = measureShape(readFileSync(join(ROOT, file), "utf8"))
    const entry = frozen[file]
    const limit = entry ?? { maxSectionEff: thresholds.maxSectionEff, h2: thresholds.maxH2 }
    const origin = entry
      ? `frozen@${limit.maxSectionEff}/${limit.h2}`
      : `threshold@${limit.maxSectionEff}/${limit.h2}`
    const overEff = measured.maxSectionEff > limit.maxSectionEff + EPSILON
    const overH2 = measured.h2 > limit.h2 + EPSILON
    if (overEff || overH2) {
      passed = false
      over.push(
        `${file} maxSectionEff=${measured.maxSectionEff} h2=${measured.h2} (${origin})` +
          `${overEff ? ` ← maxSection「${measured.maxSectionTitle}」超限` : ""}${overH2 ? " ← H2+ 超限" : ""}`,
      )
    }
  }
  for (const file of Object.keys(frozen).sort()) {
    if (!existsSync(join(ROOT, file))) {
      passed = false
      over.push(`${file} ← frozen 条目存在但文件缺失`)
      continue
    }
    if (!targets.includes(file)) {
      console.log(`  note: ${file} ← frozen 条目未被 shape.globs 匹配（搬走后请删除该条目）`)
      continue
    }
    const entry = frozen[file]
    if (
      entry !== undefined &&
      entry.maxSectionEff <= thresholds.maxSectionEff &&
      entry.h2 <= thresholds.maxH2
    ) {
      console.log(`  note: ${file} ← 已不超阈值，可从 frozen 删除`)
    }
  }
  const hopProblems = checkEntryHops(config, context)
  if (hopProblems.length > 0) {
    passed = false
    over.push(...hopProblems)
  }
  printCapped(over)
  const frozenCount = targets.filter((file) => frozen[file] !== undefined).length
  const detail = `${targets.length} 文件（${frozenCount} frozen / ${targets.length - frozenCount} threshold），阈值 maxSectionEff=${thresholds.maxSectionEff} maxH2=${thresholds.maxH2}`
  return emitGate("verify-doc-shape", passed, passed ? `${detail}，无超限` : `${detail}，见上方超限行`)
}

/** 一篇文档 prose 里链接到的仓内目标集合：文件原样收录，目录展开为其下全部 md。 */
function linkedTargetsOf(file: string, context: Context): Set<string> {
  const out = new Set<string>()
  const absolute = join(ROOT, file)
  if (!existsSync(absolute)) return out
  const lines = proseOnlyLines(readFileSync(absolute, "utf8"))
  const matcher = new RegExp(LINK_INLINE.source, "g")
  for (const line of lines) {
    let match = matcher.exec(line)
    while (match !== null) {
      const raw = (match[1] ?? "").trim()
      if (!isExternalTarget(raw)) {
        const target = normalizeTarget(raw)
        if (target !== undefined) {
          const repoRel = relative(ROOT, resolve(ROOT, dirname(file), target)).split("\\").join("/")
          if (!repoRel.startsWith("..")) {
            if (/\.md$/i.test(repoRel)) {
              out.add(repoRel)
            } else {
              for (const md of context.mdFiles) {
                if (md.startsWith(repoRel.replace(/\/?$/, "/"))) {
                  out.add(md)
                }
              }
            }
          }
        }
      }
      match = matcher.exec(line)
    }
  }
  return out
}

/** 入口跳数：shape.entryHops.globs 覆盖的文件须可从 entry 在 maxHops 跳内到达。 */
function checkEntryHops(config: GatesConfig, context: Context): string[] {
  const cfg = config.shape.entryHops
  if (cfg === undefined) return []
  const targets = expandGlobs(cfg.globs, context.allFiles).filter((file) => file !== cfg.entry)
  let reachable = linkedTargetsOf(cfg.entry, context)
  const perHop = [reachable.size]
  for (let hop = 2; hop <= cfg.maxHops; hop += 1) {
    const next = new Set(reachable)
    for (const file of reachable) {
      for (const target of linkedTargetsOf(file, context)) {
        next.add(target)
      }
    }
    reachable = next
    perHop.push(reachable.size)
  }
  console.log(`  入口跳数：入口 ${cfg.entry}，≤${cfg.maxHops} 跳可达 ${reachable.size} 文件（逐跳 ${perHop.join(" → ")}）`)
  return targets
    .filter((file) => !reachable.has(file))
    .map((file) => `${file} ← 从入口 ${cfg.maxHops} 跳内不可达`)
}

// -------------------------------------------------------------------- budgets

function checkBudgets(config: GatesConfig, context: Context): boolean {
  const manifest = readJson<BudgetManifest>(join(ROOT, config.budgets.manifest), "预算清单")
  const exempt = manifest.exempt ?? []
  const targets = new Map<string, { budget: number; source: string; pending?: PendingBudget }>()
  for (const [file, budget] of Object.entries(manifest.files ?? {})) {
    targets.set(file, { budget, source: "files" })
  }
  for (const [glob, budget] of Object.entries(manifest.globs ?? {})) {
    for (const file of expandGlobs([glob], context.allFiles)) {
      targets.set(file, { budget, source: `globs:${glob}` })
    }
  }
  for (const [file, entry] of Object.entries(manifest.pending ?? {})) {
    targets.set(file, {
      budget: entry.ceiling,
      source: `pending(→${entry.target}, ${entry.removedBy})`,
      pending: entry,
    })
  }

  const over: string[] = []
  let checked = 0
  let pendingCount = 0
  for (const file of [...targets.keys()].sort()) {
    const info = targets.get(file)
    if (info === undefined) continue
    if (matchesAny(exempt, file)) {
      console.log(`  note: ${file} ← manifest exempt，跳过`)
      continue
    }
    const absolute = join(ROOT, file)
    if (!existsSync(absolute)) {
      over.push(`${file} ← 预算清单点名但文件不存在`)
      continue
    }
    checked += 1
    const eff = round1(effectiveWords(readFileSync(absolute, "utf8")))
    if (info.pending !== undefined) {
      pendingCount += 1
      if (eff <= info.pending.target + EPSILON) {
        console.log(
          `  note: ${file} eff=${eff} 已达标（目标 ${info.pending.target}）→ 可删除 pending 项（${info.pending.removedBy}）`,
        )
      }
    }
    if (eff > info.budget + EPSILON) {
      over.push(`${file} eff=${eff} > 上限 ${info.budget}［${info.source}］`)
    }
  }
  for (const note of globCoverageNotes(Object.keys(manifest.globs ?? {}), context.allFiles)) {
    console.log(`  note: ${note}`)
  }
  printCapped(over)
  const detail = `${checked} 文件（${pendingCount} pending），files ${Object.keys(manifest.files ?? {}).length} 条 + globs ${Object.keys(manifest.globs ?? {}).length} 条`
  return emitGate(
    "verify-doc-budgets",
    over.length === 0,
    over.length === 0 ? `${detail}，无超限` : `${detail}，${over.length} 超限/缺失`,
  )
}

// ---------------------------------------------------------------------- links

const LINK_INLINE = /!?\[[^\]]*\]\(\s*<?([^)>\s]*)>?(?:\s+["'][^"']*["'])?\s*\)/g
const LINK_REF_DEF = /^\s{0,3}\[[^\]]+\]:\s*<?([^\s>]+)>?/

function isExternalTarget(target: string): boolean {
  if (target.length === 0) return true
  if (target.startsWith("#")) return true
  if (target.startsWith("//")) return true
  if (target.startsWith("~")) return true
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(target)) return true
  return false
}

function normalizeTarget(raw: string): string | undefined {
  let target = raw.trim()
  if (target.startsWith("<") && target.endsWith(">")) {
    target = target.slice(1, -1)
  }
  const hash = target.indexOf("#")
  if (hash >= 0) {
    target = target.slice(0, hash)
  }
  if (target.length === 0) return undefined
  try {
    return decodeURIComponent(target)
  } catch {
    return target
  }
}

function collectLinks(context: Context): { broken: string[]; total: number } {
  const broken: string[] = []
  let totalLinks = 0
  for (const file of context.linkScope) {
    const lines = proseOnlyLines(readFileSync(join(ROOT, file), "utf8"))
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? ""
      const targets: string[] = []
      const inline = new RegExp(LINK_INLINE.source, "g")
      let match = inline.exec(line)
      while (match !== null) {
        targets.push(match[1] ?? "")
        match = inline.exec(line)
      }
      const refDef = LINK_REF_DEF.exec(line)
      if (refDef !== null) {
        targets.push(refDef[1] ?? "")
      }
      for (const raw of targets) {
        if (isExternalTarget(raw)) continue
        const target = normalizeTarget(raw)
        if (target === undefined) continue
        totalLinks += 1
        const base = target.startsWith("/")
          ? target.slice(1)
          : join(dirname(file), target).split("\\").join("/")
        if (base.startsWith("..") || !existsExact(base, context.caseCache)) {
          broken.push(`${file}:${index + 1}: ${raw}`)
        }
      }
    }
  }
  return { broken, total: totalLinks }
}

function checkLinks(context: Context): boolean {
  const { broken, total } = collectLinks(context)
  printCapped(broken)
  return emitGate(
    "verify-md-links",
    broken.length === 0,
    broken.length === 0
      ? `${context.linkScope.length} 文件 / ${total} 条仓内链接，全部可解析`
      : `${broken.length} 条坏链 / ${total} 条仓内链接（${context.linkScope.length} 文件）`,
  )
}

// ----------------------------------------------------------------- references

const PATH_STOP = /[\s"'`|<>()[\],;：，。；、）（）【】]/

/** 取出命中点所在的整条路径 token（用于 D-P1-10 的「能否在本仓解析」判定）。 */
function pathTokenAt(line: string, index: number, length: number): string {
  let start = index
  while (start > 0 && !PATH_STOP.test(line.charAt(start - 1))) start -= 1
  let end = index + length
  while (end < line.length && !PATH_STOP.test(line.charAt(end))) end += 1
  return line.slice(start, end)
}

/**
 * D-P1-10：只有「指向本仓检出」的机器绝对路径才判红。
 * 两类判据：① 路径里出现本仓目录名/项目名（兄弟检出 `genius-invokation` 也算）⇒ 这就是本仓的机器路径，
 * 后缀即使已过期也判红；② 去掉机器前缀后的某个 ≥2 段后缀能在本仓解析到。
 * 仓外资产（NAS、外部权重目录、用户目录）两条都不满足 ⇒ 不红，避免逼作者销毁真实证据。
 */
function resolvesInRepo(rawToken: string, cache: Map<string, Set<string>>): boolean {
  let text = rawToken.split("\\").join("/").replace(/^\/?[A-Za-z]:\//, "")
  text = text.replace(/^\/(?:home|Users|mnt)\//, "")
  const segments = text.split("/").filter((segment) => segment.length > 0 && segment !== ".")
  const anchors = new Set([basename(ROOT), "genius-invokation", "genius-invokation-clean"])
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] ?? ""
    if (anchors.has(segment)) {
      return true
    }
    const suffix = segments.slice(index).join("/")
    if (segments.length - index >= 2 && existsExact(suffix, cache)) {
      return true
    }
  }
  return false
}

/** refs 扫全文（D-P1-12：机器绝对路径主要藏在代码块里），安全性由 D-P1-10 保证。 */
function collectReferences(config: GatesConfig, context: Context): string[] {
  const hits: string[] = []
  for (const file of context.refScope) {
    const lines = readFileSync(join(ROOT, file), "utf8").split(/\r?\n/)
    for (const rule of config.references.forbid) {
      for (const hit of scanForbid(lines, rule)) {
        const token = pathTokenAt(lines[hit.line - 1] ?? "", hit.index, hit.match.length)
        if (!resolvesInRepo(token, context.caseCache)) {
          continue
        }
        hits.push(`${file}:${hit.line}:${rule.id}: ${hit.text}`)
      }
    }
  }
  return hits
}

function checkReferences(config: GatesConfig, context: Context): boolean {
  const rules = config.references.forbid
  const hits = collectReferences(config, context)
  printCapped(hits)
  return emitGate(
    "verify-repository-references",
    hits.length === 0,
    hits.length === 0
      ? `${rules.length} 条规则 × ${context.refScope.length} 文件（全文），0 条指向本仓的机器绝对路径`
      : `${hits.length} 条指向本仓的机器绝对路径（仓外路径不计）`,
  )
}

// ------------------------------------------------------------------------ eol

function collectEolProblems(context: Context): {
  problems: string[]
  notes: string[]
  stored: { clean: number; crlf: number; undecidable: number }
} {
  const problems: string[] = []
  const notes: string[] = []
  const stored = { clean: 0, crlf: 0, undecidable: 0 }
  const verdicts = batchStoredHasCr(context.eolScope)
  for (const file of context.eolScope) {
    const hasCr = verdicts.get(file)
    if (hasCr === true) {
      stored.crlf += 1
      problems.push(`${file}: git 存储形态含 CR（判定与 git add 一致，非索引亦非工作树）`)
    } else if (hasCr === false) {
      stored.clean += 1
    } else {
      stored.undecidable += 1
      notes.push(`${file}: 存储形态不可判定（单文件 git 查询失败），已跳过、不判红`)
    }
    const absolute = join(ROOT, file)
    if (!existsSync(absolute)) continue
    const buffer = readFileSync(absolute)
    if (buffer.length === 0) {
      problems.push(`${file}: 空文件（应恰好一个结尾换行）`)
      continue
    }
    if (buffer[buffer.length - 1] !== 0x0a) {
      problems.push(`${file}: 缺结尾换行（应恰好一个）`)
    } else if (buffer.length >= 2 && buffer[buffer.length - 2] === 0x0a) {
      problems.push(`${file}: 结尾换行多于一个（应恰好一个）`)
    }
  }
  return { problems, notes, stored }
}

function checkEol(context: Context): boolean {
  const { problems, notes, stored } = collectEolProblems(context)
  printCapped(problems)
  for (const note of notes) {
    console.log(`  note: ${note}`)
  }
  if (context.missingFiles.length > 0) {
    console.log(
      `  note: ${context.missingFiles.length} 个 tracked 文件已从工作树删除（不参与内容判定；删除提交后即消失）`,
    )
  }
  const detail = `${context.eolScope.length} 个 md（存储形态 无 CR=${stored.clean} 含 CR=${stored.crlf} 不可判定=${stored.undecidable}）`
  return emitGate(
    "verify-md-eol",
    problems.length === 0,
    problems.length === 0 ? `${detail}，0 违规` : `${detail}，${problems.length} 违规`,
  )
}

// ----------------------------------------------------------------------- wrap

function proposeWrapFrozen(context: Context): Record<string, number> {
  const frozen: Record<string, number> = {}
  for (const file of context.mdFiles) {
    const count = wrapViolations(readFileSync(join(ROOT, file), "utf8"))
    if (count > 0) {
      frozen[file] = count
    }
  }
  return sortRecord(frozen)
}

function checkWrap(config: GatesConfig, context: Context): boolean {
  const frozen = config.wrap?.frozen ?? {}
  const over: string[] = []
  let clean = 0
  let ratcheted = 0
  for (const file of context.mdFiles) {
    const count = wrapViolations(readFileSync(join(ROOT, file), "utf8"))
    const limit = frozen[file] ?? 0
    if (count > limit) {
      over.push(`${file}: ${count} 段跨行段落 > 冻结值 ${limit}`)
    } else if (frozen[file] !== undefined) {
      ratcheted += 1
      if (count < limit) {
        console.log(`  note: ${file} 违规 ${count} < 冻结 ${limit}（可下调冻结值）`)
      }
    } else if (count === 0) {
      clean += 1
    }
  }
  for (const file of Object.keys(frozen).sort()) {
    if (!existsSync(join(ROOT, file))) {
      over.push(`${file} ← frozen 条目存在但文件缺失`)
    }
  }
  printCapped(over)
  const detail = `${context.mdFiles.length} 个 md（frozen ${ratcheted}，未冻结 ${clean} 要求 0 违规）`
  return emitGate(
    "verify-md-wrap",
    over.length === 0,
    over.length === 0 ? `${detail}，无增长` : `${detail}，${over.length} 文件超冻结值`,
  )
}

// ------------------------------------------------------- inline code paths

/** 占位符形态（`<id>`、`{slug}`、`*.md`、`...`）不判：它们描述模式，不指向具体文件。 */
const INLINE_PATH_PLACEHOLDER = /[<>{}*]|\.\.\./
/** 外部 URL 不是仓内相对路径。 */
const INLINE_PATH_URL = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//

/**
 * 取一行的行内 code span 原文（不含反引号）。反引号串长须配对：
 * 开 `N` 个反引号，收在同为 `N` 个的下一个串；未闭合则本行余下不视为 code span。
 * 只处理行内 code —— 围栏块与 front matter 由 `fencedLines` 先行置空。
 */
function inlineCodeSpans(line: string): string[] {
  const spans: string[] = []
  let index = 0
  while (index < line.length) {
    if (line.charAt(index) !== "`") {
      index += 1
      continue
    }
    let openEnd = index
    while (line.charAt(openEnd) === "`") openEnd += 1
    const fence = openEnd - index
    let cursor = openEnd
    let closeStart = -1
    while (cursor < line.length) {
      if (line.charAt(cursor) === "`") {
        let closeEnd = cursor
        while (line.charAt(closeEnd) === "`") closeEnd += 1
        if (closeEnd - cursor === fence) {
          closeStart = cursor
          break
        }
        cursor = closeEnd
        continue
      }
      cursor += 1
    }
    if (closeStart < 0) break
    spans.push(line.slice(openEnd, closeStart).trim())
    index = closeStart + fence
  }
  return spans
}

/**
 * span 里的疑似仓内路径：含 `/` 且以 `.md` 结尾（允许 `#anchor`，判定时去掉）。
 * token 两侧的 markdown 标点（引号、括号、句读）先剥掉；占位符与外部 URL 不判。
 */
function inlinePathTokens(span: string): { token: string; target: string }[] {
  const tokens: { token: string; target: string }[] = []
  for (const raw of span.split(/\s+/)) {
    const token = raw.replace(/^[([{"'`]+/, "").replace(/[)\]}>.,;:!?"'`]+$/, "")
    if (token.length === 0) continue
    const target = (token.split("#")[0] ?? "").trim()
    if (!/\/.*\.md$/i.test(target)) continue
    if (INLINE_PATH_PLACEHOLDER.test(token)) continue
    if (INLINE_PATH_URL.test(target)) continue
    tokens.push({ token, target })
  }
  return tokens
}

/** 先按引用文件所在目录相对解析，再按仓库根兜底；两者都失败才是死路径。 */
function resolvesInlinePath(target: string, file: string, cache: Map<string, Set<string>>): boolean {
  const rootRelative = target.startsWith("/")
  const fromFile = rootRelative
    ? target.slice(1)
    : join(dirname(file), target).split("\\").join("/")
  if (!fromFile.startsWith("..") && existsExact(fromFile, cache)) {
    return true
  }
  const fromRoot = rootRelative ? target.slice(1) : target
  return !fromRoot.startsWith("..") && existsExact(fromRoot, cache)
}

function collectInlineCodePathViolations(
  cfg: NonNullable<GatesConfig["inlineCodePaths"]>,
  context: Context,
): { scope: string[]; hits: { file: string; line: number; token: string }[] } {
  const exempt = (cfg.exclude ?? []).map((rule) => globToRegExp(rule.path))
  const scope = expandGlobs(cfg.globs ?? [], context.mdFiles).filter(
    (file) => !exempt.some((matcher) => matcher.test(file)),
  )
  const hits: { file: string; line: number; token: string }[] = []
  for (const file of scope) {
    const lines = fencedLines(readFileSync(join(ROOT, file), "utf8"))
    for (let index = 0; index < lines.length; index += 1) {
      for (const span of inlineCodeSpans(lines[index] ?? "")) {
        for (const { token, target } of inlinePathTokens(span)) {
          if (!resolvesInlinePath(target, file, context.caseCache)) {
            hits.push({ file, line: index + 1, token })
          }
        }
      }
    }
  }
  return { scope, hits }
}

function proposeInlineCodePathsFrozen(config: GatesConfig, context: Context): Record<string, number> {
  const cfg = config.inlineCodePaths
  if (cfg === undefined) return {}
  const frozen: Record<string, number> = {}
  for (const hit of collectInlineCodePathViolations(cfg, context).hits) {
    frozen[hit.file] = (frozen[hit.file] ?? 0) + 1
  }
  return sortRecord(frozen)
}

/**
 * A18：链接门禁是散文扫描，行内 code 里的仓内 `.md` 路径它不判，死路径会静默腐烂。
 * 本门禁反向只扫行内 code span，按 frozen 逐文件冻结存量、禁止增长（同 `verify-md-wrap`）。
 */
function checkInlineCodePaths(config: GatesConfig, context: Context): boolean {
  const cfg = config.inlineCodePaths
  if (cfg === undefined) {
    return emitGate("verify-inline-code-paths", true, "配置缺少 inlineCodePaths 段 ⇒ 跳过")
  }
  const { scope, hits } = collectInlineCodePathViolations(cfg, context)
  const frozen = cfg.frozen ?? {}
  const perFile = new Map<string, { line: number; token: string }[]>()
  for (const hit of hits) {
    const list = perFile.get(hit.file)
    if (list === undefined) {
      perFile.set(hit.file, [{ line: hit.line, token: hit.token }])
    } else {
      list.push({ line: hit.line, token: hit.token })
    }
  }
  const details: string[] = []
  const over: string[] = []
  let ratcheted = 0
  let clean = 0
  for (const file of scope) {
    const found = perFile.get(file) ?? []
    const limit = frozen[file] ?? 0
    if (found.length > limit) {
      over.push(`${file}: ${found.length} 条死路径 > 冻结值 ${limit}`)
      for (const hit of found) {
        details.push(`${file}:${hit.line}: ${hit.token}`)
      }
    } else if (frozen[file] !== undefined) {
      ratcheted += 1
      if (found.length < limit) {
        console.log(`  note: ${file} 违规 ${found.length} < 冻结 ${limit}（可下调冻结值）`)
      }
    } else if (found.length === 0) {
      clean += 1
    }
  }
  for (const file of Object.keys(frozen).sort()) {
    if (!existsSync(join(ROOT, file))) {
      over.push(`${file} ← frozen 条目存在但文件缺失`)
    }
  }
  printCapped(details)
  printCapped(over)
  const detail = `${scope.length} 文件（frozen ${ratcheted}，未冻结 ${clean} 要求 0 违规）`
  return emitGate(
    "verify-inline-code-paths",
    over.length === 0,
    over.length === 0 ? `${detail}，行内 code 路径全部可解析` : `${detail}，${over.length} 文件超冻结值`,
  )
}

// ----------------------------------------------------------------- wikilinks

const WIKILINK = /!?\[\[([^\]]+)\]\]/g

/** `[[X|display]]` / `[[X#anchor]]` / `[[X#anchor|display]]` 都取目标 X。 */
function wikilinkTarget(inner: string): string {
  return ((inner.split("|")[0] ?? "").split("#")[0] ?? "").trim()
}

function stripExtension(name: string): string {
  const dot = name.lastIndexOf(".")
  return dot > 0 ? name.slice(0, dot) : name
}

/**
 * vault 内全部文件的 basename（含去扩展名形态）索引。Obsidian 的 basename 匹配覆盖整棵 vault，
 * 不只 `.md`：`[[AlphaGoNaturePaper]]` 指向 `references/AlphaGoNaturePaper.pdf` 是合法链接。
 */
const VAULT_BASENAMES = new Map<string, Set<string>>()

function vaultBasenames(vaultDir: string): Set<string> {
  const cached = VAULT_BASENAMES.get(vaultDir)
  if (cached !== undefined) return cached
  const names = new Set<string>()
  const stack = [join(ROOT, vaultDir)]
  while (stack.length > 0) {
    const directory = stack.pop() ?? ""
    let entries: Dirent[]
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.name === ".obsidian" || entry.name === "node_modules" || entry.name === ".git") {
        continue
      }
      if (entry.isDirectory()) {
        stack.push(join(directory, entry.name))
        continue
      }
      names.add(entry.name)
      names.add(stripExtension(entry.name))
    }
  }
  VAULT_BASENAMES.set(vaultDir, names)
  return names
}

/**
 * Obsidian 语义：不带 `/` 的 X 在 vault 内按 basename 解析；带 `/` 的 X 按路径解析
 * （允许省略 `.md` 后缀），先按引用文件所在目录相对、再按 vault 根兜底。
 */
function resolvesWikilink(
  target: string,
  file: string,
  vaultDir: string,
  cache: Map<string, Set<string>>,
): boolean {
  if (target.length === 0) return false
  if (!target.includes("/")) {
    return vaultBasenames(vaultDir).has(target)
  }
  const cleaned = target.replace(/\/+$/, "")
  const candidates = /\.md$/i.test(cleaned) ? [cleaned] : [cleaned, `${cleaned}.md`]
  for (const candidate of candidates) {
    const fromFile = join(dirname(file), candidate).split("\\").join("/")
    if (!fromFile.startsWith("..") && existsExact(fromFile, cache)) {
      return true
    }
  }
  for (const candidate of candidates) {
    if (existsExact(`${vaultDir}${candidate}`, cache)) {
      return true
    }
  }
  return false
}

function collectWikilinkViolations(
  cfg: NonNullable<GatesConfig["wikilinks"]>,
  context: Context,
): { outside: string[]; inside: { file: string; line: number; target: string }[]; scope: string[] } {
  const vaultDir = cfg.vault.endsWith("/") ? cfg.vault : `${cfg.vault}/`
  const exempt = (cfg.exclude ?? []).map((rule) => globToRegExp(rule.path))
  const scope = context.mdFiles.filter((file) => !exempt.some((matcher) => matcher.test(file)))
  const outside: string[] = []
  const inside: { file: string; line: number; target: string }[] = []
  for (const file of scope) {
    const lines = proseOnlyLines(readFileSync(join(ROOT, file), "utf8"))
    const fromVault = file.startsWith(vaultDir)
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? ""
      const matcher = new RegExp(WIKILINK.source, "g")
      let match = matcher.exec(line)
      while (match !== null) {
        const target = wikilinkTarget(match[1] ?? "")
        if (fromVault) {
          if (!resolvesWikilink(target, file, vaultDir, context.caseCache)) {
            inside.push({ file, line: index + 1, target })
          }
        } else {
          outside.push(`${file}:${index + 1}: ${match[0]}`)
        }
        match = matcher.exec(line)
      }
    }
  }
  return { outside, inside, scope }
}

function proposeWikilinkFrozen(config: GatesConfig, context: Context): Record<string, number> {
  const cfg = config.wikilinks
  if (cfg === undefined) return {}
  const frozen: Record<string, number> = {}
  for (const hit of collectWikilinkViolations(cfg, context).inside) {
    frozen[hit.file] = (frozen[hit.file] ?? 0) + 1
  }
  return sortRecord(frozen)
}

/**
 * S8：`packages/gitcg-theory/**` 是 Obsidian vault，用 `[[wikilink]]` 导航，markdown 链接门禁不识别。
 * 两条规则：vault 外出现 `[[...]]` 即红（不设冻结）；vault 内目标必须可解析，存量按逐文件冻结禁止增长。
 * 扫描口径与指纹/链接同源（prose-only）：行内 code 里以 `[[...]]` 举例说明语法不自我举报。
 */
function checkWikilinks(config: GatesConfig, context: Context): boolean {
  const cfg = config.wikilinks
  if (cfg === undefined) {
    return emitGate("verify-wikilinks", true, "配置缺少 wikilinks 段 ⇒ 跳过")
  }
  const vaultDir = cfg.vault.endsWith("/") ? cfg.vault : `${cfg.vault}/`
  const { outside, inside, scope } = collectWikilinkViolations(cfg, context)
  const frozen = cfg.frozen ?? {}
  const perFile = new Map<string, { line: number; target: string }[]>()
  for (const hit of inside) {
    const list = perFile.get(hit.file)
    if (list === undefined) {
      perFile.set(hit.file, [{ line: hit.line, target: hit.target }])
    } else {
      list.push({ line: hit.line, target: hit.target })
    }
  }
  const details: string[] = []
  const over: string[] = []
  let ratcheted = 0
  let clean = 0
  // vault 外：出现即红，不设冻结。
  for (const item of outside) {
    over.push(`${item} ← vault 外不得出现 wikilink（vault = ${vaultDir}）`)
  }
  const vaultFiles = scope.filter((file) => file.startsWith(vaultDir))
  for (const file of vaultFiles) {
    const found = perFile.get(file) ?? []
    const limit = frozen[file] ?? 0
    if (found.length > limit) {
      over.push(`${file}: ${found.length} 条不可解析 wikilink > 冻结值 ${limit}`)
      for (const hit of found) {
        details.push(`${file}:${hit.line}: ${hit.target}`)
      }
    } else if (frozen[file] !== undefined) {
      ratcheted += 1
      if (found.length < limit) {
        console.log(`  note: ${file} 违规 ${found.length} < 冻结 ${limit}（可下调冻结值）`)
      }
    } else if (found.length === 0) {
      clean += 1
    }
  }
  for (const file of Object.keys(frozen).sort()) {
    if (!file.startsWith(vaultDir)) {
      over.push(`${file} ← frozen 条目不在 vault 内（${vaultDir}）`)
      continue
    }
    if (!existsSync(join(ROOT, file))) {
      over.push(`${file} ← frozen 条目存在但文件缺失`)
    }
  }
  printCapped(details)
  printCapped(over)
  const detail = `vault 外命中 ${outside.length} 条；vault 内 ${vaultFiles.length} 个 md（frozen ${ratcheted}，未冻结 ${clean} 要求 0 违规）`
  return emitGate(
    "verify-wikilinks",
    over.length === 0,
    over.length === 0 ? `${detail}，全部可解析` : `${detail}，${over.length} 处违规`,
  )
}

// ---------------------------------------------------------------------- alias

function checkAlias(config: GatesConfig): boolean {
  const { path, noH2, why } = config.alias
  const absolute = join(ROOT, path)
  if (!existsSync(absolute)) {
    return emitGate("verify-alias", true, `${path} 不存在 ⇒ 跳过（别名文件尚未落地）`)
  }
  if (!noH2) {
    return emitGate("verify-alias", true, `${path} 未开启 noH2 断言 ⇒ 跳过`)
  }
  const lines = readFileSync(absolute, "utf8").split(/\r?\n/)
  const h2Lines: number[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ""
    if (H2_LINE.test(line)) {
      h2Lines.push(index + 1)
      console.log(`  hit: ${path}:${index + 1}: ## ${line.slice(3).trim()}`)
    }
  }
  if (h2Lines.length === 0) {
    return emitGate("verify-alias", true, `${path} 无 H2（0 个），符合别名约束`)
  }
  return emitGate("verify-alias", false, `${path} 出现 ${h2Lines.length} 个 H2（${why}）`)
}

// ------------------------------------------------------------------ languages

const LANG_SUFFIX = /\.([A-Za-z]{2}(?:-[A-Za-z0-9]{2,4})?)\.md$/
const README_VARIANT = /^\.?\/?README(?:\.[A-Za-z0-9-]{2,6})?\.md$/

function linkTargetsOf(line: string): string[] {
  const targets: string[] = []
  const matcher = new RegExp(LINK_INLINE.source, "g")
  let match = matcher.exec(line)
  while (match !== null) {
    targets.push((match[1] ?? "").trim())
    match = matcher.exec(line)
  }
  return targets
}

/**
 * 语言政策：只维护中文与英文。两条规则：
 * ① 文档名不得带被禁（或未知）语言后缀；
 * ② 与默认语言版配对的本地化文件，两侧都必须有恰 `switchItems` 项的语言切换行，目标存在且不含被禁语言。
 */
function collectLanguageProblems(
  config: GatesConfig,
  context: Context,
): { problems: string[]; suffixFiles: string[]; switches: string[] } {
  const problems: string[] = []
  const suffixFiles: string[] = []
  const switches: string[] = []
  const cfg = config.languages
  if (cfg === undefined) {
    return { problems: ["配置缺少 languages 段"], suffixFiles, switches }
  }
  const allowed = new Set((cfg.allowed ?? []).map((lang) => lang.toLowerCase()))
  const forbidden = new Set((cfg.forbidSuffixes ?? []).map((lang) => lang.toLowerCase()))

  for (const file of context.langScope) {
    const suffix = LANG_SUFFIX.exec(file)
    if (suffix === null) continue
    const lang = (suffix[1] ?? "").toLowerCase()
    suffixFiles.push(`${file} [${lang}]`)
    if (!allowed.has(lang)) {
      problems.push(
        `${file}: 语言后缀 .${lang}.md ${forbidden.has(lang) ? "属被禁语言" : "不在允许集合"}（只维护 ${
          [...allowed].join("/")
        }）`,
      )
    }
  }

  const pairMembers = new Set<string>()
  for (const file of context.langScope) {
    const suffix = LANG_SUFFIX.exec(file)
    if (suffix === null) continue
    const lang = (suffix[1] ?? "").toLowerCase()
    if (!allowed.has(lang)) continue
    const base = `${file.slice(0, file.length - suffix[0].length)}.md`
    if (!existsExact(base, context.caseCache)) {
      problems.push(`${file}: 本地化版本缺少默认语言版本 ${base}`)
      continue
    }
    pairMembers.add(file)
    pairMembers.add(base)
  }

  for (const file of [...pairMembers].sort()) {
    const absolute = join(ROOT, file)
    if (!existsSync(absolute)) continue
    const lines = fencedLines(readFileSync(absolute, "utf8"))
    let found: { line: number; targets: string[] } | undefined
    for (let index = 0; index < lines.length && found === undefined; index += 1) {
      const targets = linkTargetsOf(lines[index] ?? "")
      if (targets.length >= 2 && targets.every((target) => README_VARIANT.test(target))) {
        found = { line: index + 1, targets }
      }
    }
    if (found === undefined) {
      problems.push(
        `${file}: 未找到语言切换行（应为 ${cfg.switchItems} 项中英链接，形如 [中文版](./README.md) | [English Version](./README.en.md)）`,
      )
      continue
    }
    switches.push(`${file}:${found.line}: ${found.targets.join(" | ")}`)
    if (found.targets.length !== cfg.switchItems) {
      problems.push(
        `${file}:${found.line}: 语言切换行有 ${found.targets.length} 项，应为 ${cfg.switchItems} 项`,
      )
    }
    for (const target of found.targets) {
      const lang = LANG_SUFFIX.exec(target)
      if (lang !== null && !allowed.has((lang[1] ?? "").toLowerCase())) {
        problems.push(`${file}:${found.line}: 切换行含被禁语言 ${target}`)
      }
      const rel = target.startsWith("/")
        ? target.slice(1)
        : join(dirname(file), target).split("\\").join("/")
      if (!existsExact(rel, context.caseCache)) {
        problems.push(`${file}:${found.line}: 切换行目标不存在 ${target}`)
      }
    }
  }
  return { problems, suffixFiles, switches }
}

function checkLanguages(config: GatesConfig, context: Context): boolean {
  const { problems, suffixFiles, switches } = collectLanguageProblems(config, context)
  console.log(
    `  语言后缀文档: ${suffixFiles.length > 0 ? suffixFiles.join(", ") : "(无)"}`,
  )
  for (const item of switches) {
    console.log(`  切换行: ${item}`)
  }
  printCapped(problems)
  const items = config.languages?.switchItems ?? 2
  return emitGate(
    "verify-doc-languages",
    problems.length === 0,
    problems.length === 0
      ? `只维护中英双语（${suffixFiles.length} 个后缀文件 / ${switches.length} 处切换行，各恰 ${items} 项且目标存在）`
      : `${problems.length} 违规（语言政策：只维护中英双语）`,
  )
}

// ------------------------------------------------------------------- cli-help

/** 从 `packages/gi-agent/package.json` 抽 `gnx` 命令名（配置真源指向的路径）。 */
function readGnxCommands(config: GatesConfig): string[] {
  const cfg = config.cliHelp
  if (cfg === undefined) return []
  const absolute = join(ROOT, cfg.packageJson)
  if (!existsSync(absolute)) return []
  const parsed = JSON.parse(readFileSync(absolute, "utf8")) as { scripts?: Record<string, string> }
  const prefix = new RegExp(`^${cfg.scriptPrefix.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+\\S`)
  return Object.entries(parsed.scripts ?? {})
    .filter(([, value]) => prefix.test(value))
    .map(([command]) => command)
}

/** 从生成物的 `## 命令名册` 段解析第一列命令名（含反引号剥除）。 */
function readRosterCommands(content: string): string[] {
  const lines = content.split(/\r?\n/)
  const start = lines.findIndex((line) => line.trimEnd() === "## 命令名册")
  if (start < 0) return []
  const commands: string[] = []
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? ""
    if (line.startsWith("|")) {
      const cell = (line.split("|")[1] ?? "").trim()
      if (cell.length === 0 || cell === "命令" || /^-+$/.test(cell)) continue
      commands.push(cell.replace(/^`|`$/g, ""))
      continue
    }
    if (commands.length > 0) break
  }
  return commands
}

function firstDifferingLine(expected: string, actual: string): { line: number; expected: string; actual: string } {
  const left = expected.split("\n")
  const right = actual.split("\n")
  const max = Math.max(left.length, right.length)
  for (let index = 0; index < max; index += 1) {
    const want = left[index] ?? "<缺行>"
    const got = right[index] ?? "<缺行>"
    if (want !== got) {
      return { line: index + 1, expected: want, actual: got }
    }
  }
  return { line: 1, expected: "", actual: "" }
}

function brief(text: string): string {
  return text.length > 90 ? `${text.slice(0, 90)}…` : text
}

function checkCliHelp(config: GatesConfig): boolean {
  const cfg = config.cliHelp
  if (cfg === undefined) {
    return emitGate("verify-cli-help-freshness", false, "配置缺少 cliHelp 段")
  }
  const problems: string[] = []
  let expected = ""
  try {
    expected = renderCliHelp({ root: ROOT })
  } catch (error) {
    problems.push(`渲染失败：${error instanceof Error ? error.message : String(error)}`)
  }
  const absolute = join(ROOT, cfg.path)
  let content = ""
  if (!existsSync(absolute)) {
    problems.push(`${cfg.path} 缺失（生成物未落盘，请跑 --write）`)
  } else {
    content = readFileSync(absolute, "utf8")
    if (expected.length > 0 && content !== expected) {
      const diff = firstDifferingLine(expected, content)
      problems.push(
        `${cfg.path}:${diff.line} 与源码重生成结果不一致（期望「${brief(diff.expected)}」/ 实际「${brief(diff.actual)}」）⇒ 请跑 pnpm exec gnx scripts/docs/cli-help.ts --write`,
      )
    }
  }

  const expectedCommands = readGnxCommands(config)
  const listed = content.length > 0 ? readRosterCommands(content) : []
  const listedSet = new Set(listed)
  const expectedSet = new Set(expectedCommands)
  const missing = expectedCommands.filter((command) => !listedSet.has(command))
  const extra = [...new Set(listed)].filter((command) => !expectedSet.has(command))
  if (missing.length > 0) {
    problems.push(`名册缺 ${missing.length} 条：${missing.slice(0, 5).join(", ")}${missing.length > 5 ? " …" : ""}`)
  }
  if (extra.length > 0) {
    problems.push(`名册多 ${extra.length} 条（源里已无该脚本）：${extra.slice(0, 5).join(", ")}${extra.length > 5 ? " …" : ""}`)
  }

  printCapped(problems)
  const detail = `名册 ${listed.length}/${expectedCommands.length} 条，双向完备；生成物 ${cfg.path}`
  return emitGate(
    "verify-cli-help-freshness",
    problems.length === 0,
    problems.length === 0 ? `${detail} 与源码逐字节一致` : `${detail}，${problems.length} 处不一致`,
  )
}

// --------------------------------------------- terminology-first-occurrence

const POINTER_LINK = /\]\(\s*<?([^)>\s]*)>?(?:\s+["'][^"']*["'])?\s*\)/
const POINTER_CODE = /`([^`]+)`/

/**
 * 术语表「首次出现」列（判据真源：docs/terminology.md 与 docs/terminology-zh.md 的表头注释）：
 * 指向的文件必须逐字含该行术语形态（主表取 English 列、中文表取「当前中文」列，大小写敏感）；
 * 指向必须在取池内（tracked ∪ 未跟踪未忽略 = context.allFiles，被 ignore 的产物目录判红）；
 * markdown 链接相对表文件所在目录解析，行内 code 路径相对仓根；「—」= 找不到合适归属，放行但计数；
 * 指向术语表自身永真命中、不构成归属，判红；每行单元格数须等于表定义（防批注残留型越界）。
 * 本门禁只防退化：「定义处 vs 过程文档」的语义判定超出机械能力，靠评审治理。
 */
function checkTerminologyFirstOccurrence(config: GatesConfig, context: Context): boolean {
  const tables = config.terminology?.tables ?? []
  if (tables.length === 0) {
    return emitGate("verify-terminology-first-occurrence", false, "配置缺少 terminology.tables 段")
  }
  const inPool = new Set(context.allFiles)
  const tablePaths = new Set(tables.map((table) => table.path))
  const problems: string[] = []
  const details: string[] = []
  for (const table of tables) {
    const absolute = join(ROOT, table.path)
    if (!existsSync(absolute)) {
      problems.push(`${table.path} ← 配置点名但文件不存在`)
      continue
    }
    const tableDir = dirname(table.path)
    const lines = readFileSync(absolute, "utf8").split(/\r?\n/)
    let rows = 0
    let dash = 0
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? ""
      if (!line.startsWith("|")) continue
      const cells = line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim())
      if (cells.length === 0 || cells.every((cell) => /^:?-{2,}:?$/.test(cell))) continue
      if (cells[table.pointerColumn] === "首次出现") continue
      rows += 1
      const at = `${table.path}:${index + 1}`
      if (cells.length !== table.columns) {
        problems.push(`${at}: 单元格数 ${cells.length} ≠ 表定义 ${table.columns}（疑似残留批注或缺列）`)
        continue
      }
      const term = (cells[table.termColumn] ?? "").replace(/^`+|`+$/g, "")
      const cell = cells[table.pointerColumn] ?? ""
      if (cell === "—" || cell === "-" || cell.length === 0) {
        dash += 1
        continue
      }
      const link = POINTER_LINK.exec(cell)
      const code = link === null ? POINTER_CODE.exec(cell) : null
      const pointer =
        link !== null
          ? { base: resolve(ROOT, tableDir), raw: link[1] ?? "" }
          : code !== null
            ? { base: ROOT, raw: code[1] ?? "" }
            : undefined
      if (pointer === undefined) {
        problems.push(`${at}: 「首次出现」单元格既非链接也非行内 code 路径：「${brief(cell)}」`)
        continue
      }
      if (isExternalTarget(pointer.raw)) {
        problems.push(`${at}: 指向仓外目标「${pointer.raw}」（首次出现必须是仓内文件）`)
        continue
      }
      const target = normalizeTarget(pointer.raw)
      if (target === undefined) {
        problems.push(`${at}: 指向为空（只有锚点？）：「${pointer.raw}」`)
        continue
      }
      const repoRel = relative(ROOT, resolve(pointer.base, target)).split("\\").join("/")
      if (repoRel.startsWith("..")) {
        problems.push(`${at}: 指向解析到仓外：「${pointer.raw}」`)
        continue
      }
      if (tablePaths.has(repoRel)) {
        problems.push(`${at}: 指向术语表自身（${repoRel}），永真命中不构成归属`)
        continue
      }
      if (!inPool.has(repoRel)) {
        problems.push(`${at}: 目标不在取池（tracked ∪ 未跟踪未忽略）或不存在：${repoRel}`)
        continue
      }
      if (term.length === 0) {
        problems.push(`${at}: 术语列为空`)
        continue
      }
      if (!readFileSync(join(ROOT, repoRel), "utf8").includes(term)) {
        problems.push(`${at}: 目标不逐字含「${term}」（${repoRel}）`)
      }
    }
    details.push(`${table.label} ${rows} 行（— ${dash}）`)
  }
  printCapped(problems)
  return emitGate(
    "verify-terminology-first-occurrence",
    problems.length === 0,
    problems.length === 0
      ? `${details.join(" + ")}，全部「在池 ∧ 逐字命中」`
      : `${details.join(" + ")}，${problems.length} 行违规`,
  )
}

// ---------------------------------------------------------- terminology aliases

/**
 * verify-terminology：禁用别名不出现在受治理 md。
 * 禁用集 = ① 主表「不要译作」列（实时解析，人工登记）＋ ② 配置 legacyAliases（措辞改写落地时的旧措辞快照）。
 * 存量按 别名×文件 冻结（ratchet）：不得超过冻结值，未冻结的 别名×文件 任何命中即红；
 * 冻结值只降不增，清理存量后随 PR 下调。allow 段先剥除「新措辞含旧词」的合法子串再判。
 * 扫描域 = scan.globs 的 md 减去 aliases.exclude 与两张术语表自身（「不要译作」列必然含禁用别名）。
 */
function checkTerminologyAliases(config: GatesConfig, context: Context): boolean {
  const cfg = config.terminology?.aliases
  if (cfg === undefined) {
    return emitGate("verify-terminology", false, "配置缺少 terminology.aliases 段")
  }
  // ① 实时解析主表「不要译作」列
  const banned = new Set<string>()
  const mainTable = config.terminology?.tables.find((table) => table.columns === 4)
  if (mainTable !== undefined && existsSync(join(ROOT, mainTable.path))) {
    for (const line of readFileSync(join(ROOT, mainTable.path), "utf8").split(/\r?\n/)) {
      if (!line.startsWith("|")) continue
      const cells = line.split("|").slice(1, -1).map((cell) => cell.trim())
      if (cells.length !== 4) continue
      const alias = cells[3] ?? ""
      if (alias.length > 0 && alias !== "—" && alias !== "不要译作" && !/^:?-{2,}:?$/.test(alias)) {
        banned.add(alias.replace(/^`+|`+$/g, ""))
      }
    }
  }
  // ② 改写旧措辞快照
  for (const entry of cfg.legacyAliases) {
    banned.add(entry.value)
  }
  const allowFor = (alias: string): string[] =>
    (cfg.allow ?? []).filter((rule) => rule.alias === alias).map((rule) => rule.pattern)

  const excludeMatchers = cfg.exclude.map((rule) => globToRegExp(rule.path))
  const tablePaths = new Set((config.terminology?.tables ?? []).map((table) => table.path))
  const scope = expandGlobs(config.scan.globs, context.allFiles).filter(
    (file) =>
      /\.md$/i.test(file) &&
      !tablePaths.has(file) &&
      !excludeMatchers.some((matcher) => matcher.test(file)),
  )

  const problems: string[] = []
  const notes: string[] = []
  let frozenHits = 0
  for (const file of scope) {
    const text = readFileSync(join(ROOT, file), "utf8")
    for (const alias of banned) {
      let haystack = text
      for (const pattern of allowFor(alias)) {
        haystack = haystack.split(pattern).join("")
      }
      const count = haystack.split(alias).length - 1
      if (count === 0) continue
      const limit = cfg.frozen[alias]?.[file] ?? 0
      if (count > limit) {
        problems.push(`${file}: 禁用别名「${alias}」${count} 处 > 冻结值 ${limit}`)
      } else {
        frozenHits += 1
        if (count < limit) {
          notes.push(`${file}: 「${alias}」${count} < 冻结值 ${limit}（可下调）`)
        }
      }
    }
  }
  for (const [alias, files] of Object.entries(cfg.frozen)) {
    for (const file of Object.keys(files)) {
      if (!existsSync(join(ROOT, file))) {
        problems.push(`${file}: 冻结条目（「${alias}」）存在但文件缺失`)
      } else if (!scope.includes(file)) {
        notes.push(`${file}: 冻结条目（「${alias}」）已出扫描域（如已迁入 records），可删除该条`)
      }
    }
  }
  printCapped(problems)
  for (const note of notes) {
    console.log(`  note: ${note}`)
  }
  const frozenTotal = Object.values(cfg.frozen).reduce(
    (sum, files) => sum + Object.keys(files).length,
    0,
  )
  return emitGate(
    "verify-terminology",
    problems.length === 0,
    problems.length === 0
      ? `禁用集 ${banned.size} 条 × ${scope.length} 文件，冻结 ${frozenTotal} 条（命中 ${frozenHits}），无新增`
      : `禁用集 ${banned.size} 条 × ${scope.length} 文件，${problems.length} 处超冻结/新增`,
  )
}

// ---------------------------------------------------------------- records format

const RECORD_PATH = /^docs\/records\/([^/]+)\/([^/]+)\/(20\d\d-[01]\d-[0-3]\d-.+\.md)$/
const RECORD_STATUS = /^Status: (\S+)/

/** verify-records-format：路径两轴封闭集 + 首三行 + implemented 必含 Alternatives considered。 */
function checkRecordsFormat(config: GatesConfig, context: Context): boolean {
  const cfg = config.recordsFormat
  if (cfg === undefined) {
    return emitGate("verify-records-format", false, "配置缺少 recordsFormat 段")
  }
  const excludeMatchers = cfg.exclude.map((rule) => globToRegExp(rule.path))
  const scope = expandGlobs(cfg.globs, context.allFiles).filter(
    (file) => !excludeMatchers.some((matcher) => matcher.test(file)),
  )
  const problems: string[] = []
  let checked = 0
  for (const file of scope) {
    const pathMatch = RECORD_PATH.exec(file)
    if (pathMatch === null) {
      problems.push(`${file}: 路径不符 docs/records/{lifecycle}/{class}/YYYY-MM-DD-slug.md 两轴形态`)
      continue
    }
    const [, lifecycle = "", klass = ""] = pathMatch
    if (!cfg.lifecycles.includes(lifecycle)) {
      problems.push(`${file}: lifecycle「${lifecycle}」不在封闭集 ${cfg.lifecycles.join("/")}`)
      continue
    }
    if (!cfg.classes.includes(klass)) {
      problems.push(`${file}: class「${klass}」不在封闭集 ${cfg.classes.join("/")}`)
      continue
    }
    checked += 1
    const lines = readFileSync(join(ROOT, file), "utf8").split(/\r?\n/)
    if (!(lines[0] ?? "").startsWith("# Agent Note: ")) {
      problems.push(`${file}:1: 首行须为「# Agent Note: <title>」`)
    }
    if ((lines[1] ?? "").trim() !== "") {
      problems.push(`${file}:2: 第二行须为空行`)
    }
    const status = RECORD_STATUS.exec(lines[2] ?? "")
    if (status === null) {
      problems.push(`${file}:3: 第三行须为「Status: <lifecycle> —— <理由>」`)
    } else if (status[1] !== lifecycle) {
      problems.push(`${file}:3: Status「${status[1]}」与目录 lifecycle「${lifecycle}」不一致`)
    }
    if (lifecycle === "implemented") {
      const text = lines.join("\n")
      if (!/^## Alternatives considered$/m.test(text)) {
        problems.push(`${file}: implemented 记录必含「## Alternatives considered」节`)
      }
    }
  }
  printCapped(problems)
  return emitGate(
    "verify-records-format",
    problems.length === 0,
    problems.length === 0
      ? `${checked} 篇记录，首三行/两轴/Alternatives 全合规`
      : `${checked} 篇记录，${problems.length} 处违规`,
  )
}

// --------------------------------------------------------------- list / emit

function listMeasurements(config: GatesConfig, context: Context): void {
  console.log("# --list：只打印实测值，不判红")
  console.log(`# root: ${ROOT}`)
  console.log(`# unit: effective_words = ASCII words + CJK chars / ${EFFECTIVE_DIVISOR}`)
  console.log(
    `# files: ${context.tracked.length} tracked + ${context.untracked.length} untracked-unignored = ${context.allFiles.length}（md ${context.mdFiles.length}）`,
  )

  console.log("")
  console.log("## fingerprint（prose-only 命中数）")
  const exemptMatchers = config.fingerprint.exempt.map((rule) => globToRegExp(rule.path))
  for (const file of resolveFingerprintFiles(config.fingerprint.files, context.allFiles)) {
    if (exemptMatchers.some((matcher) => matcher.test(file))) {
      console.log(`  ${file}  exempt（跳过扫描）`)
      continue
    }
    const absolute = join(ROOT, file)
    if (!existsSync(absolute)) {
      console.log(`  ${file}  missing（跳过扫描，不判红）`)
      continue
    }
    const lines = fingerprintLines(readFileSync(absolute, "utf8"))
    const counts = config.fingerprint.forbid.map((rule) => `${rule.id}=${scanForbid(lines, rule).length}`)
    console.log(`  ${file}  eff=${round1(effectiveWords(lines.join("\n")))}  ${counts.join(" ")}`)
  }

  console.log("")
  console.log("## budgets（scripts/doc-budgets.manifest.json）")
  const manifest = readJson<BudgetManifest>(join(ROOT, config.budgets.manifest), "预算清单")
  const rows: string[] = []
  for (const [file, budget] of Object.entries(manifest.files ?? {})) {
    rows.push(`${file}|${budget}|files`)
  }
  for (const [glob, budget] of Object.entries(manifest.globs ?? {})) {
    for (const file of expandGlobs([glob], context.allFiles)) {
      rows.push(`${file}|${budget}|${glob}`)
    }
  }
  for (const [file, entry] of Object.entries(manifest.pending ?? {})) {
    rows.push(`${file}|${entry.ceiling}|pending→${entry.target}(${entry.removedBy})`)
  }
  for (const row of rows.sort()) {
    const [file = "", budget = ""] = row.split("|")
    const absolute = join(ROOT, file)
    const eff = existsSync(absolute) ? round1(effectiveWords(readFileSync(absolute, "utf8"))) : Number.NaN
    console.log(`  ${file}  eff=${eff}  budget=${budget} ［${row.split("|")[2] ?? ""}］`)
  }

  console.log("")
  console.log(`## links（globs=${(config.scan?.globs ?? []).join(", ")}，exclude ${(config.scan?.exclude ?? []).length} 条）`)
  const linkResult = collectLinks(context)
  console.log(`  扫描 ${context.linkScope.length} 文件，仓内链接 ${linkResult.total} 条，坏链 ${linkResult.broken.length} 条`)
  for (const item of linkResult.broken) {
    console.log(`  ${item}`)
  }

  console.log("")
  console.log("## references（全文扫描 + 只对指向本仓的机器绝对路径判红）")
  console.log(`  扫描 ${context.refScope.length} 文件（全文，含围栏块与行内 code）`)
  for (const rule of config.references.forbid) {
    console.log(`  ${rule.id}: ${rule.pattern}`)
  }
  for (const item of collectReferences(config, context)) {
    console.log(`  ${item}`)
  }

  console.log("")
  console.log("## eol（git 存储形态 + 结尾换行）")
  const eolResult = collectEolProblems(context)
  console.log(
    `  扫描 ${context.eolScope.length} 文件：存储形态 无 CR=${eolResult.stored.clean} 含 CR=${eolResult.stored.crlf} 不可判定=${eolResult.stored.undecidable}`,
  )
  for (const item of eolResult.problems) {
    console.log(`  ${item}`)
  }

  console.log("")
  console.log("## wrap（违规数 > 0）")
  const wrapFrozen = proposeWrapFrozen(context)
  for (const [file, count] of Object.entries(wrapFrozen)) {
    console.log(`  ${file}  ${count}`)
  }

  console.log("")
  console.log("## inline-code-paths（行内 code span 里的死 .md 路径，全量）")
  const inlineCfg = config.inlineCodePaths
  if (inlineCfg === undefined) {
    console.log("  （配置缺少 inlineCodePaths 段）")
  } else {
    const { scope, hits } = collectInlineCodePathViolations(inlineCfg, context)
    console.log(
      `  扫描 ${scope.length} 文件（globs=${(inlineCfg.globs ?? []).join(", ")}，exclude ${(inlineCfg.exclude ?? []).length} 条），违规 ${hits.length} 条`,
    )
    for (const hit of hits) {
      console.log(`  ${hit.file}:${hit.line}:${hit.token}`)
    }
  }

  console.log("")
  console.log("## wikilinks（Obsidian [[...]]，全量）")
  const wikiCfg = config.wikilinks
  if (wikiCfg === undefined) {
    console.log("  （配置缺少 wikilinks 段）")
  } else {
    const { outside, inside, scope } = collectWikilinkViolations(wikiCfg, context)
    const vaultDir = wikiCfg.vault.endsWith("/") ? wikiCfg.vault : `${wikiCfg.vault}/`
    console.log(
      `  扫描 ${scope.length} 个 md（vault = ${vaultDir}）：vault 外命中 ${outside.length} 条，vault 内不可解析 ${inside.length} 条`,
    )
    for (const item of outside) {
      console.log(`  vault 外: ${item}`)
    }
    for (const hit of inside) {
      console.log(`  ${hit.file}:${hit.line}:${hit.target}`)
    }
  }

  console.log("")
  console.log("## languages（政策：只维护中英双语）")
  const langResult = collectLanguageProblems(config, context)
  console.log(
    `  allowed=${(config.languages?.allowed ?? []).join("/")} forbid=${(config.languages?.forbidSuffixes ?? []).join("/")} switchItems=${config.languages?.switchItems ?? 2}`,
  )
  for (const item of langResult.suffixFiles) {
    console.log(`  后缀文件: ${item}`)
  }
  for (const item of langResult.switches) {
    console.log(`  切换行: ${item}`)
  }
  for (const item of langResult.problems) {
    console.log(`  违规: ${item}`)
  }

  console.log("")
  console.log("## cli-help（生成物新鲜度）")
  const cliStats = collectCliHelpStats({ root: ROOT })
  console.log(
    `  名册 ${cliStats.commands} 条；路由表 ${cliStats.routeRows} 行；KNOWN 源 ${cliStats.knownSources}、usage 源 ${cliStats.usageSources}（模块内 ${cliStats.moduleSources}）、无结构化源 ${cliStats.noStructuredSource}（代码区不含 --flag 字面量 ${cliStats.purePositional} / 代码区含 --flag 字面量但无结构化源 ${cliStats.unstructured}）`,
  )
  console.log(
    `  锚点重算 ${cliStats.anchorRecomputed.length} 条：${cliStats.anchorRecomputed.length > 0 ? cliStats.anchorRecomputed.join(", ") : "（无）"}`,
  )
  if (cliStats.anchorUnresolved.length > 0) {
    console.log(`  锚点无法重算（原样保留）：${cliStats.anchorUnresolved.join(", ")}`)
  }

  console.log("")
  console.log(
    "## frozen 候选（整段替换 docs-gates.json 的 shape.frozen / wrap.frozen / inlineCodePaths.frozen / wikilinks.frozen）",
  )
  console.log(
    JSON.stringify(
      {
        shape: { frozen: proposeShapeFrozen(config, context) },
        wrap: { frozen: wrapFrozen },
        inlineCodePaths: { frozen: proposeInlineCodePathsFrozen(config, context) },
        wikilinks: { frozen: proposeWikilinkFrozen(config, context) },
      },
      null,
      2,
    ),
  )
}

function emitConfig(config: GatesConfig, context: Context): void {
  const next: GatesConfig = {
    ...config,
    shape: { ...config.shape, frozen: proposeShapeFrozen(config, context) },
    wrap: { frozen: proposeWrapFrozen(context) },
    inlineCodePaths: {
      ...config.inlineCodePaths,
      globs: config.inlineCodePaths?.globs ?? [],
      frozen: proposeInlineCodePathsFrozen(config, context),
    },
    wikilinks: {
      ...config.wikilinks,
      vault: config.wikilinks?.vault ?? "packages/gitcg-theory/",
      frozen: proposeWikilinkFrozen(config, context),
    },
  }
  console.log(JSON.stringify(next, null, 2))
}

function main(): void {
  const config = readConfig()
  const context = buildContext(config)

  if (LIST_MODE) {
    listMeasurements(config, context)
    process.exit(0)
  }
  if (EMIT_CONFIG) {
    emitConfig(config, context)
    process.exit(0)
  }

  console.log("== docs gates ==")
  console.log(`config: ${CONFIG_PATH}`)
  const results = [
    checkFingerprint(config, context),
    checkDocShape(config, context),
    checkBudgets(config, context),
    checkLinks(context),
    checkReferences(config, context),
    checkEol(context),
    checkWrap(config, context),
    checkInlineCodePaths(config, context),
    checkWikilinks(config, context),
    checkAlias(config),
    checkLanguages(config, context),
    checkCliHelp(config),
    checkTerminologyFirstOccurrence(config, context),
    checkTerminologyAliases(config, context),
    checkRecordsFormat(config, context),
  ]
  const failed = results.filter((passed) => !passed).length
  console.log("")
  console.log(`== ${results.length - failed}/${results.length} gates PASS ==`)
  process.exit(failed === 0 ? 0 : 1)
}

main()
