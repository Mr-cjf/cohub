/**
 * PATCH (cohub): 资源基址 + 角色 sprite 基址注入。
 *
 * 上游 theme.ts / assets.ts / agentManager.ts 用 `/sprites/...`、`/rooms/...`
 * 绝对路径，且 sprite 基址由 role 通过 ROLE_TO_CHAR / Office 主题 cast 决定。
 * cohub 的两处需求：
 *
 *  1. 资源必须走认证端点 `/api/cohub/office/assets/claude-office/<rel>`（同源，
 *     不回源站、不走 CDN），因此在路径前拼一个运行时可设的 base。
 *  2. 【模型决定身份、职责只装饰】spriteBase 由调用方（DSH 控制器）选择，
 *     role 只贡献 name / hat / 工牌。因此角色 → sprite 基址的映射由外部注入，
 *     未注入时回退上游默认行为（保持上游可独立运行）。
 *
 * 这是本仓库对上游的唯一行为补丁，其余 reducer / BFS / walk / 渲染保持原样。
 */

import { createContext, useContext, type CSSProperties } from 'react'

/**
 * PATCH (cohub) F: 原生 sprite 层的社区原画皮肤帧。
 *
 * 调用方按 (roleId, 原生 sprite 朝向) 注入一个单帧取景样式（图集里的一列站姿），
 * Character 有帧时把 sprite 层换成该帧、不请求 Claude-1 皮肤也不探测 walk 帧；
 * 无帧时完全走上游原逻辑。不改 reducer / 寻路 / 步态。
 */
export interface OfficeSkinFrame {
  style: CSSProperties
  view: string
  mirror: boolean
  label: string
  /** 原生 sprite 的身高基准（px）：stack 需要同高，脚锚才有参照。 */
  bodyHeight: number
  bodyWidth: number
}
export type OfficeSkinFrameLookup = (roleId: string, direction: string) => OfficeSkinFrame | null

/**
 * PATCH (cohub) G: 角色 idle 动画（透明 WebM + 静态 poster）。
 *
 * 只对**拥有该片段**的皮肤（当前仅 deepseek 正面）注入；没有片段的角色一律返回 null，
 * 继续走上面的静态皮肤帧 / 上游 sprite，绝不因此多发一次 404 请求。
 * 组件由注入方提供（`idleClipHost`），vendor 侧不 import 包内实现，保持上游可独立运行。
 */
export interface OfficeIdleClip {
  /** 透明 WebM（真 alpha，loop/muted/playsInline）。 */
  videoUrl: string
  /** 首帧 poster（同一人物、同裁剪，媒体未就绪/暂停/不支持时显示）。 */
  posterUrl: string
  /** 定位样式（绝对定位 + 脚锚，与静态皮肤帧同一坐标系）。 */
  style: CSSProperties
  mirror: boolean
  /** 身高基准（px）：stack 需要同高，脚锚才有参照。 */
  bodyHeight: number
  bodyWidth: number
  label: string
}
export type OfficeIdleClipLookup = (
  roleId: string,
  direction: string,
  /** 原生观察到的「是否真的在走 / 是否在打字」，由资格规则决定是否播。 */
  mediaState?: { stepping: boolean; typing: boolean },
) => OfficeIdleClip | null
export type OfficeIdleClipHostProps = {
  clip: OfficeIdleClip
  name: string
  color: string
  /** false = 不动（motion 关闭 / 离屏 / 用户要求减少动态）：只显示 poster。 */
  playing: boolean
  /** 诊断用：角色在原生 reducer 里的状态名。 */
  state: string
  /** 已解码社区帧或 MIT 原生角色，始终作为媒体底层。 */
  fallback?: import('react').ReactNode
}
export type OfficeIdleClipHost = (props: OfficeIdleClipHostProps) => JSX.Element | null

/** PATCH C: 每个 OfficeRoot 的资源/模型身份独立，卸载不清别的实例。 */
export const OfficeAssetContext = createContext<{
  resolve: (path: string) => string
  sprites: Map<string, string>
  skinFrame?: OfficeSkinFrameLookup
  /** PATCH G：idle 动画片段查询（无片段的角色返回 null）。 */
  idleClip?: OfficeIdleClipLookup
  /** PATCH G：渲染 idle 动画的组件（由注入方提供，vendor 不 import 包内实现）。 */
  idleClipHost?: OfficeIdleClipHost
  /** PATCH G：动效总开关（OfficeRoot 的 motion prop）；false 时动画只显示 poster。 */
  motion?: boolean
} | null>(null)
export function useOfficeAssets() { return useContext(OfficeAssetContext) }

let assetBase = ''
/** role -> sprite 基址（如 'Claude-1'）。空表示按上游默认由 role 推导。 */
const spriteBaseByRole = new Map<string, string>()

/** base 形如 '' 或 '/api/cohub/office/assets/claude-office'（不带尾斜杠） */
export function setAssetBase(base: string): void {
  const trimmed = String(base ?? '').trim().replace(/\/+$/, '')
  assetBase = trimmed
}

export function getAssetBase(): string {
  return assetBase
}

/** 把上游的绝对资源路径换成带认证前缀的路径 */
export function assetUrl(path: string): string {
  if (assetBase === '' || path === '') return path
  if (/^(?:[a-z]+:)?\/\//i.test(path) || path.startsWith('data:')) return path
  return path.startsWith('/') ? `${assetBase}${path}` : `${assetBase}/${path}`
}

export function setSpriteBaseForRole(role: string, base: string | null | undefined): void {
  const key = String(role ?? '').trim()
  if (key === '') return
  const value = String(base ?? '').trim()
  if (value === '') spriteBaseByRole.delete(key)
  else spriteBaseByRole.set(key, value)
}

export function spriteBaseForRole(role: string): string | null {
  return spriteBaseByRole.get(String(role ?? '').trim()) ?? null
}

/** 测试/卸载用：清空全部注入状态 */
export function resetUpstreamOverrides(): void {
  assetBase = ''
  spriteBaseByRole.clear()
}
