// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

// hidden-info-estimator 接入效果的配对 A/B 评估：
//   --estimated <rl-dataset.json>   estimated 臂（hidden_estimate 全字段）
//   --control   <rl-dataset.json>   控制臂（同对局，estimate 字段置零）
// 流程：两臂各自按同一 holdout 切分 → train 上训练线性 value artifact →
// holdout 上评估 mae/rmse；另报告估计特征的非零率与单特征区分度。

import { parseArgs } from "node:util"
import { writeFile } from "node:fs/promises"
import { loadRlDatasetInput } from "../../datasets/rl-input.js"
import { buildValueDatasetFromRlDataset } from "../../datasets/rl-value.js"
import { buildLinearValueArtifactFromDataset } from "../../value/build-linear-value-artifact.js"
import { evaluateValueDataset } from "../../value/evaluate.js"
import { flattenNumericRecord } from "../../utils/flatten.js"
import type { MlValueDataset } from "../../contracts/index.js"

const HIDDEN_FEATURE_KEYS = [
  "opponent_hand_estimate.hidden_hand_count",
  "opponent_hand_estimate.deck_remaining",
  "opponent_hand_estimate.expected_event",
  "opponent_hand_estimate.expected_equipment",
  "opponent_hand_estimate.expected_support",
  "opponent_hand_estimate.expected_food",
  "opponent_hand_estimate.expected_resonance",
  "opponent_hand_estimate.response_heal",
  "opponent_hand_estimate.response_dice_fix",
  "opponent_hand_estimate.response_swap",
  "opponent_hand_estimate.response_burst",
  "opponent_hand_estimate.known_revealed_cards",
  "opponent_hand_estimate.deck_draw_ratio",
] as const

async function main() {
  const { values } = parseArgs({
    options: {
      estimated: { type: "string", default: "" },
      control: { type: "string", default: "" },
      "holdout-fraction": { type: "string", default: "0.2" },
      "holdout-seed": { type: "string", default: "hidden_estimate_ab_v1" },
      out: { type: "string", default: "" },
    },
    strict: false,
  })
  if (!values.estimated || !values.control) {
    throw new Error("--estimated and --control are required")
  }
  const holdoutFraction = Number(values["holdout-fraction"]) || 0.2
  const holdoutSeed = values["holdout-seed"] as string

  const arms: Record<string, string> = {
    estimated: values.estimated as string,
    control: values.control as string,
  }

  const report: Record<string, unknown> = {
    holdout_fraction: holdoutFraction,
    holdout_seed: holdoutSeed,
    arms: {} as Record<string, unknown>,
  }
  const armReports = report.arms as Record<string, unknown>

  for (const [arm, path] of Object.entries(arms)) {
    const rlDataset = await loadRlDatasetInput(path)
    const train = buildValueDatasetFromRlDataset(rlDataset, {
      datasetId: `${arm}.train`,
      subset: "train",
      holdoutFraction,
      holdoutSeed,
    })
    const holdout = buildValueDatasetFromRlDataset(rlDataset, {
      datasetId: `${arm}.holdout`,
      subset: "holdout",
      holdoutFraction,
      holdoutSeed,
    })
    const artifact = buildLinearValueArtifactFromDataset(train, { topFeatureCount: 64 })
    const evalHoldout = evaluateValueDataset(artifact, holdout)
    const evalTrain = evaluateValueDataset(artifact, train)

    // 特征统计（仅 estimated 臂有意义，但两臂同算便于对照）
    const featureStats = computeFeatureStats(holdout)

    armReports[arm] = {
      train_samples: train.samples.length,
      holdout_samples: holdout.samples.length,
      artifact_feature_count: Object.keys(artifact.feature_weights ?? {}).length,
      holdout_mae: evalHoldout.mae,
      holdout_rmse: evalHoldout.rmse,
      train_mae: evalTrain.mae,
      train_rmse: evalTrain.rmse,
      hidden_feature_nonzero_rate: Object.fromEntries(
        HIDDEN_FEATURE_KEYS.map((k) => [k, featureStats.nonZeroRate[k] ?? 0]),
      ),
      hidden_feature_win_loss_mean_gap: Object.fromEntries(
        HIDDEN_FEATURE_KEYS.map((k) => [k, featureStats.winLossMeanGap[k] ?? 0]),
      ),
      artifact_hidden_weights: Object.fromEntries(
        Object.entries(artifact.feature_weights ?? {}).filter(([k]) =>
          (HIDDEN_FEATURE_KEYS as readonly string[]).includes(k),
        ),
      ),
    }
    console.log(
      `[${arm}] train=${train.samples.length} holdout=${holdout.samples.length} ` +
        `holdout_mae=${evalHoldout.mae?.toFixed(4)} holdout_rmse=${evalHoldout.rmse?.toFixed(4)} ` +
        `train_mae=${evalTrain.mae?.toFixed(4)}`,
    )
  }

  const est = armReports.estimated as { holdout_mae: number | null; holdout_rmse: number | null }
  const ctrl = armReports.control as { holdout_mae: number | null; holdout_rmse: number | null }
  report.delta = {
    holdout_mae: (est.holdout_mae ?? 0) - (ctrl.holdout_mae ?? 0),
    holdout_rmse: (est.holdout_rmse ?? 0) - (ctrl.holdout_rmse ?? 0),
    note: "负值 = estimated 臂误差更低 = 隐藏信息估计改善 value 模型表现",
  }
  console.log(
    `Δ holdout mae (est - ctrl) = ${(report.delta as { holdout_mae: number }).holdout_mae.toFixed(4)}`,
  )

  if (values.out) {
    await writeFile(values.out as string, `${JSON.stringify(report, null, 2)}\n`, "utf8")
    console.log(`report written: ${values.out}`)
  }
}

function computeFeatureStats(dataset: MlValueDataset): {
  nonZeroRate: Record<string, number>
  winLossMeanGap: Record<string, number>
} {
  const nonZeroRate: Record<string, number> = {}
  const winLossMeanGap: Record<string, number> = {}
  for (const key of HIDDEN_FEATURE_KEYS) {
    let nonZero = 0
    let winSum = 0
    let winCount = 0
    let lossSum = 0
    let lossCount = 0
    for (const sample of dataset.samples) {
      const flat = flattenNumericRecord(
        sample.feature_slots as Record<string, unknown> | undefined,
      )
      const value = Number(flat[key] ?? 0)
      if (value !== 0) nonZero++
      if (sample.target_value > 0) {
        winSum += value
        winCount++
      } else if (sample.target_value < 0) {
        lossSum += value
        lossCount++
      }
    }
    nonZeroRate[key] = dataset.samples.length > 0 ? nonZero / dataset.samples.length : 0
    const winMean = winCount > 0 ? winSum / winCount : 0
    const lossMean = lossCount > 0 ? lossSum / lossCount : 0
    winLossMeanGap[key] = winMean - lossMean
  }
  return { nonZeroRate, winLossMeanGap }
}

main().catch((error) => {
  console.error("run-ab-hidden-estimate-eval fatal error:", error)
  process.exit(1)
})
