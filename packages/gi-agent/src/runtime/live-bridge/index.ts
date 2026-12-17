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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

export {
  LiveMcpBridge,
  type LiveActionEffectV1,
  type LiveBridgeCommandResult,
  type LiveBridgeEndpoint,
  type LiveBridgeIoError,
  type LiveBridgeMethod,
  type LiveBridgeMetrics,
  type LiveBridgeOptions,
  type LiveDecisionLogEntry,
} from "./live-mcp-bridge.js"

export {
  buildOpencodePerGameConfig,
  emptyLiveLlmJsonlMetrics,
  launchLiveAgentProcess,
  parseLiveLlmJsonlMetrics,
  resolveMonorepoRoot,
  type LaunchLiveAgentOptions,
  type LaunchedLiveAgent,
  type LiveExternalBackendConfig,
  type LiveLlmAgentBackendConfig,
  type LiveLlmJsonlMetrics,
  type LiveOpencodeBackendConfig,
  type LiveOpponentBackendConfig,
  type LiveToolExposureMode,
} from "./live-agent-launcher.js"

export {
  formatLiveH2hSuiteReportMarkdown,
  medianOf,
  planLiveH2hDryRun,
  runLiveH2hMatchup,
  runLiveH2hSuite,
  summarizePairedSeeds,
  validateLiveH2hConfig,
  wilson95Interval,
  type LiveH2hConfigValidation,
  type LiveH2hDryRunPlan,
  type LiveH2hGameRow,
  type LiveH2hMatchupConfig,
  type LiveH2hMatchupSummary,
  type LiveH2hPairedSeatSummary,
  type LiveH2hSuiteConfig,
  type LiveH2hSuiteMatchupEntry,
  type LiveH2hSuiteSummary,
  type RunLiveH2hOptions,
} from "./live-h2h-runner.js"
