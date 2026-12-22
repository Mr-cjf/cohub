/**
 * 上游办公室闭包的 bundle 入口。
 *
 * 只导出冻结契约 OfficeRoot，以及少量供测试/接线的辅助函数。
 * 由 scripts/build-office-upstream.js 用 Bun 打成 IIFE（react 为外部依赖，
 * 必须来自宿主 factory 的 require('react')，绝不打包第二份 React）。
 */
export {
  OfficeRoot,
  OFFICE_WORLD, clampOfficeZoom, fitOfficeZoom,
  OfficeUpstream,
  type OfficeRoleSpec,
  type OfficeRunSpec,
  type OfficeRunStatus,
  type OfficeMode,
  type OfficeRootProps,
} from "./OfficeRoot";
export {
  setAssetBase,
  assetUrl,
  setSpriteBaseForRole,
  spriteBaseForRole,
  getAssetBase,
  resetUpstreamOverrides,
} from "../../../vendor/claude-office/src/officeSpriteOverride";
export { AnimatedIdleSkin } from "./animated-idle-skin";
export { WALK_FRAME_MS, WALK_FRAMES, walkFrame, walkFramePaths } from "../../../vendor/claude-office/src/walk";
export {
  initialOfficeState,
  reduceOffice,
  stepOffice,
  pickSpot,
} from "../../../vendor/claude-office/src/officeReducer";
export { findWaypointPath } from "../../../vendor/claude-office/src/agentManager";
export { ROOMS } from "../../../vendor/claude-office/src/rooms";
export { getSpritePath } from "../../../vendor/claude-office/src/theme";

import * as bridge from "./OfficeRoot";
export default bridge.OfficeUpstream;

export {selectScopedRuns, selectGlobalRuns, pickPrimaryRun, runLedgerKey, nativeSkinForModelFamily, reconcileRuns, createRunLedger, runStatusText, roleShortLabel} from "./run-adapter";
export {createDispatcher, framesFromMs, planRosterSync, withoutKeys, actionRole, FRAME_MS, MAX_FRAMES} from "./dispatch-adapter";
