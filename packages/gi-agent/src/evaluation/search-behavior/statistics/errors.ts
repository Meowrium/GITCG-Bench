// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * statistics 层的结构化错误。
 *
 * 只有**输入违规或配置违规**才抛错（空表、零权重、非有限值、在 test 上调参、
 * 冻结配置自相矛盾）。样本不足、replicate 不足、区间过宽这类"证据不够"的
 * 结论**不抛错**，走返回值的 `insufficientReasons`，避免下游把异常当失败处理、
 * 或把捕获到的异常误当成"等效"。
 */

/** 错误码闭集（超集覆盖 requirements.json `errors` 的 analysis 部分）。 */
export type AnalysisErrorCode =
  | "invalid-input"
  | "empty-rows"
  | "zero-weight"
  | "invalid-numeric-value"
  | "duplicate-state-id"
  | "invalid-config"
  | "test-access-violation"
  | "insufficient-replicates"
  | "insufficient-common-valid-states"
  | "insufficient-lineages"

export class AnalysisError extends Error {
  readonly code: AnalysisErrorCode

  constructor(code: AnalysisErrorCode, message: string) {
    super(`[${code}] ${message}`)
    this.name = "AnalysisError"
    this.code = code
  }
}
