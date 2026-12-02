/** Character - one person in the office: sprite, walk cycle, worn seasonal piece, bubbles and state labels. */
import { currentSeason, useSeasonArt } from '../season'
import { SANTA_HAT, halloweenPiece, hatKindOf, hatMirrored, hatOnHead, maskOnEyes, pieceTransform, spriteKey, useHeadAnchor, wearsOverlayHat, type HalloweenPiece } from '../hat'
import { EYES } from '../eyes'
import { HAT_FIT } from '../hatFit'
import React, { useRef, useState, useEffect } from 'react'
import { Agent, AgentState } from '../types'
import SpeechBubble from './SpeechBubble'
import ResilientImg from './ResilientImg'
import EffectBubble from './EffectBubble'
import { getEffect } from '../agentManager'
import { ROLE_TO_CHAR, BOSS_ROLE } from '../config'
import { getSpritePath, useTheme } from '../theme'
import { useVariant } from '../incident'
import { incidentPropFor } from '../incidentAssets'
import { useWalkFrames, walkFrame } from '../walk'
import { isMainAgent, isHardNeedsYou, needsYouBadge, needsYouShort } from '../mainState'
import { useT } from '../i18n'
import { useOfficeAssets } from '../officeSpriteOverride'

export { ROLE_TO_CHAR }


interface CharacterProps {
  agent: Agent
  /** Milliseconds the agent has been in the 'idle' state (for sleeping bubble) */
  idleDurationMs?: number
  /** Override z-index (for agents sitting behind desks) */
  zIndex?: number
  /** Show typing indicator (about to post a Slack message) */
  isTyping?: boolean
  /** Show the agent's project (its Claude Code session) — when several sessions share the office */
  showProject?: boolean
  /** Click to inspect (the sprite becomes the click target; see .character-wrapper.clickable in office.css) */
  onClick?: (agentId: string) => void
  /** This character's card is open: a ring at its feet */
  inspected?: boolean
}

// Movement direction → sprite variant
// front-left  = moving up-right
// front-right = moving up-left
// rear-left   = moving down-right
// rear-right  = not used for walking (idle/sitting only)
type SpriteDirection = 'front-left' | 'front-right' | 'rear-left' | 'rear-right'

function getDirectionFromDelta(dx: number, dy: number): SpriteDirection {
  // In isometric view:
  //   up-right   → front-left
  //   up-left    → front-right
  //   down-right → rear-left
  //   down-left  → front-left (facing camera, moving left)
  if (dy < 0 && dx >= 0)  return 'front-left'   // up-right
  if (dy < 0 && dx < 0)   return 'front-right'  // up-left
  if (dy >= 0 && dx >= 0)  return 'rear-left'    // down-right
  return 'front-left'                             // down-left
}

function getCharBase(role: string): string {
  return ROLE_TO_CHAR[role] ?? 'employee-3'
}

function getAnimState(state: AgentState): string {
  switch (state) {
    case 'working':             return 'working'
    case 'walking-to-manager':
    case 'walking-to-desk':     return 'walking'
    case 'talking-to-manager':  return 'talking'
    case 'coffee-break':        return 'coffee'
    case 'new-hire':            return 'new-hire'
    default:                    return 'idle'
  }
}

// Speech bubble only shown briefly when statusText changes (like posting to Slack)
const BUBBLE_MS = 3200
const SPEAKING_Z = 99

function shouldShowBubble(state: AgentState): boolean {
  return state === 'talking-to-manager'
}

// A signal's scene (src/officeReducer.ts) wears an existing effect sprite
const SCENE_SPRITES: Record<NonNullable<Agent['scene']>['kind'], string> = {
  shipping: '/sprites/effects/rocket.png',
  shipped:  '/sprites/effects/party.png',
  red:      '/sprites/effects/build-failed.png',
  pushed:   '/sprites/effects/github-pr-merge.png',
}

// Opposite direction for random "looking around"
const OPPOSITE: Record<SpriteDirection, SpriteDirection> = {
  'front-left': 'rear-right',
  'front-right': 'rear-left',
  'rear-left': 'front-right',
  'rear-right': 'front-left',
}

const Character: React.FC<CharacterProps> = ({ agent, idleDurationMs = 0, zIndex, isTyping, showProject, onClick, inspected }) => {
  const tr = useT()
  const prevPosRef = useRef({ x: agent.position.x, y: agent.position.y })
  const lastMoveRef = useRef(0) // when this character last changed position (ms)
  const directionRef = useRef<SpriteDirection>(agent.spriteFacing ?? 'front-right')
  const [turnedAround, setTurnedAround] = useState(false)

  // While a speech bubble shows, the speaker is lifted above every other
  // character (they are stacked by y, up to ~95) and under the incident tint
  // (100), so tags and bubbles of whoever stands in front cannot cover it.
  // The boss shouting a prompt across the office is agent.callout (src/officeReducer.ts bossShout)
  const shout = agent.callout?.kind === 'shout' ? agent.callout : null
  const bubbleText = shout?.text ?? (shouldShowBubble(agent.state) && agent.statusText ? agent.statusText : null)
  // Why the shout's number in the key: the same words shouted twice ("yes", "yes") pop a new bubble
  const bubbleKey = shout ? `shout-${shout.seq}` : bubbleText
  const [speaking, setSpeaking] = useState(false)
  useEffect(() => {
    if (!bubbleText) { setSpeaking(false); return }
    setSpeaking(true)
    const timer = setTimeout(() => setSpeaking(false), BUBBLE_MS)
    return () => clearTimeout(timer)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bubbleKey])

  const isMoving = agent.state === 'new-hire' || agent.state === 'walking-to-desk' || agent.state === 'walking-to-manager' ||
    agent.state === 'coffee-break' || agent.state === 'completed' || agent.state === 'changing-room'

  // Calculate movement direction when walking
  const dx = agent.position.x - prevPosRef.current.x
  const dy = agent.position.y - prevPosRef.current.y

  // Why the position, not the state: coffee breaks and new hires count as
  // "moving" while standing still; only a position change means legs move.
  // Why a remembered time, not this render's delta: React renders twice in
  // development (StrictMode), and the second pass sees no delta because the
  // first just updated prevPosRef; 250 ms (~15 animation frames) also bridges
  // a frame where the walker happens not to advance.
  const moved = isMoving && (Math.abs(dx) > 0.005 || Math.abs(dy) > 0.005)
  const now = Date.now()
  if (moved) lastMoveRef.current = now
  const stepping = isMoving && now - lastMoveRef.current < 250
  if (moved) {
    directionRef.current = getDirectionFromDelta(dx, dy)
  } else if (!isMoving && agent.spriteFacing) {
    // At a spot — use the spot's facing direction (or opposite if turned around)
    directionRef.current = turnedAround ? OPPOSITE[agent.spriteFacing] : agent.spriteFacing
  }
  prevPosRef.current = { x: agent.position.x, y: agent.position.y }

  // Randomly turn around while working at desk for random durations
  useEffect(() => {
    if (agent.state !== 'working') {
      setTurnedAround(false)
      return
    }

    // cancelledRef prevents stale callbacks from firing after cleanup
    const cancelledRef = { current: false }
    let timeout: ReturnType<typeof setTimeout>

    const scheduleTurn = () => {
      if (cancelledRef.current) return
      // Wait 3–15 seconds before turning
      const waitTime = 3000 + Math.random() * 12000
      timeout = setTimeout(() => {
        if (cancelledRef.current) return
        setTurnedAround(prev => !prev)
        // Stay turned for 1–6 seconds then maybe turn back
        const stayTime = 1000 + Math.random() * 5000
        timeout = setTimeout(() => {
          if (cancelledRef.current) return
          setTurnedAround(prev => !prev)
          scheduleTurn()
        }, stayTime)
      }, waitTime)
    }

    scheduleTurn()
    return () => {
      cancelledRef.current = true
      clearTimeout(timeout)
    }
  }, [agent.state])

  const animState = getAnimState(agent.state)
  const charBase = getCharBase(agent.role)
  const theme = useTheme() // Why: re-render on theme toggle so sprite path updates
  useWalkFrames() // Why: re-render when this sprite's stride frames turn out to exist
  useSeasonArt() // Why: re-render when this sprite's seasonal copy turns out to exist
  const assets = useOfficeAssets()
  const scopedBase = assets?.sprites.get(agent.id)
  // PATCH (cohub): 社区原画皮肤帧。注入方给 (roleId, 原生朝向) → 图集里的一列站姿取景；
  // 有帧时 sprite 层只画这一帧（不再是整张图集），且绝不请求 Claude-1 皮肤、不探测 walk 帧。
  // 素材只有正/背三张站姿、没有步行帧，所以帧存在时站立图用的是内联占位，
  // walkFrame 不参与，脚底位置仍由样式里的 foot 锚决定。没有帧就完整走上游原逻辑。
  const skinFrame = assets?.skinFrame?.(agent.id, directionRef.current) ?? null
  // PATCH (cohub) G: idle 动画。资格规则（是否站定/是否在跑任务/状态白名单）在注入方
  // `model-skins.ts` 的 `idleClipEligible` 里，vendor 只如实转交原生观察到的
  // 「真的在走（stepping）」与「正在打字（isTyping）」；没资格时 lookup 返回 null，
  // 于是继续用上面的静态皮肤帧 —— 绝不把正面 idle 套到背面/走路/打字/工作态上。
  const idleClip = assets?.idleClip?.(agent.id, directionRef.current, { stepping, typing: !!isTyping }) ?? null
  const idleHost = assets?.idleClipHost ?? null
  const idleAnimated = idleClip !== null && typeof idleHost === 'function'
  const stackBox = idleAnimated ? idleClip : skinFrame
  // 社区 ID 只参与图集查询；原生路径只使用原生基址。
  const nativeBase = scopedBase && !['deepseek', 'gpt', 'gemini'].includes(scopedBase) ? scopedBase : 'Claude-1'
  const standingSrc = assets
    ? assets.resolve(`/sprites/characters/${nativeBase}-${directionRef.current}.png`)
    : getSpritePath(agent.id, agent.role, charBase, directionRef.current)
  // 图集只有站姿；原生回退继续沿用真实 walk 帧。
  const spriteSrc = skinFrame ? standingSrc : walkFrame(standingSrc, stepping, now)
  // In December everyone wears a Santa hat, placed on the head measured from
  // the sprite itself (src/hat.ts), so every cast and custom sprite gets one.
  // Who wears it (NO_HAT) is decided by the standing sprite's name, which a
  // walk frame's name would not match; where it sits is measured on the frame
  // actually drawn, so the hat bobs with the head through the walk cycle.
  // At Halloween it is a witch hat or a mask instead (src/hat.ts halloweenPiece);
  // a mask covers the face, so from behind there is nothing to draw
  const season = currentSeason()
  const facingAway = directionRef.current.startsWith('rear')
  const santa = season === 'christmas' && wearsOverlayHat(standingSrc)
  const spooky: HalloweenPiece | null = season === 'halloween' ? halloweenPiece(standingSrc) : null
  const piece: HalloweenPiece | null = skinFrame
    ? null // 皮肤帧不是上游 sprite：头顶锚点量不出来，帽子会飘。职责装饰由外壳的工牌标记承担。
    : santa
      ? SANTA_HAT
      : spooky && !(spooky.kind === 'mask' && facingAway) ? spooky : null
  const head = useHeadAnchor(spriteSrc, piece !== null)
  // A mask on a listed sprite goes by its eye holes (src/eyes.ts), not by the head
  const facingRight = directionRef.current.endsWith('right')
  const key = spriteKey(standingSrc)
  const onEyes = piece?.kind === 'mask' ? maskOnEyes(piece, EYES[key], facingRight) : null
  // A hat goes on the measured head, nudged by hand for this sprite if it needs it (src/hatFit.ts)
  const hatKind = piece ? hatKindOf(piece) : null
  const onHead = head && piece?.kind === 'hat' ? hatOnHead(head, piece, hatKind ? HAT_FIT[hatKind][key] : undefined) : null
  void theme
  const variant = useVariant() // Why: re-render when incident mode flips so the failure bubble shows/hides
  // Prod is down: each kind of agent grabs its prop (pager, megaphone, ...)
  const prop = variant === 'incident' ? incidentPropFor(agent.role) : null

  // A session's Claude wears its main-thread state: a hand up while it waits on
  // you, a warning on an API error, a broom during a memory wipe, a glass of
  // water while its background workers are still out, the typing bubble while
  // a turn runs, and sleeping.png once it has been idle for 30 s (getEffect).
  const main = isMainAgent(agent)
  const mainState = main ? agent.mainState : undefined
  const needsYou = mainState === 'needs-you' ? agent.needsYou : undefined
  const hardNeedsYou = isHardNeedsYou(needsYou)
  // A deploy shipping, a red run, a push to main: shown unless a hand is up or the API failed
  const scene = agent.state !== 'completed' ? agent.scene : undefined
  let effectSrc: string | null = null
  let badge: { text: string; cls: string } | null = null
  // The Claude a prompt was shouted at looks up: a "!" for as long as the boss's bubble shows
  const heard = agent.callout?.kind === 'heard' && !needsYou && mainState !== 'error'
  if (heard) badge = { text: agent.callout!.text, cls: 'heard' }
  else if (isTyping) effectSrc = '/sprites/effects/typing.png'
  else if (needsYou) badge = { text: needsYouBadge(needsYou.kind), cls: hardNeedsYou ? 'needs-you' : 'soft' }
  else if (mainState === 'error') badge = { text: '⚠', cls: 'error' }
  else if (scene) effectSrc = SCENE_SPRITES[scene.kind]
  else if (mainState === 'compacting') effectSrc = null
  else if (mainState === 'waiting') effectSrc = '/sprites/effects/glass-water.png'
  else if (mainState === 'working' && agent.state === 'working') effectSrc = '/sprites/effects/typing.png'
  else effectSrc = getEffect(agent.state, idleDurationMs, agent.statusText, agent.id, agent.task, agent.role, agent.lastFailed, agent.effectKind)

  const projectTag = showProject && agent.project ? agent.project : null
  // The state label under the sprite replaces the project tag (which it then carries)
  const stateLabel = needsYou
    ? `${needsYouShort(needsYou.kind)}${projectTag ? ` · ${projectTag}` : ''}`
    : mainState === 'error' ? `${tr('ui.character.apiError')}${projectTag ? ` · ${projectTag}` : ''}` : null
  const tooltip = [agent.name, projectTag, main && agent.statusText ? `— ${agent.statusText}` : null].filter(Boolean).join(' ')

  const fallbackSprite = (skinFrame ? (
            <span
              className="char-sprite char-skin-frame"
              role="img"
              aria-label={agent.name}
              data-skin-frame={`${skinFrame.view}${skinFrame.mirror ? '-mirrored' : ''}`}
              data-skin-static="原画站姿 · 无 walkcycle"
              style={{
                ...skinFrame.style,
                // 2048 图集缩到 92px 显示：不要上游像素化的锐化。
                imageRendering: 'auto',
                filter: `drop-shadow(0 0 1px ${agent.color}) drop-shadow(0 0 0.5px #000)`,
              }}
            />
          ) : (
          <ResilientImg
            src={spriteSrc}
            alt={agent.name}
            className="char-sprite"
            style={{
              height: agent.id.startsWith('boss-') ? 85 : 78,
              width: 'auto',
              filter: `drop-shadow(0 0 1px ${agent.color}) drop-shadow(0 0 0.5px #000)`,
            }}
            draggable={false}
          />
          ));

  return (
    <div
      className={`character-wrapper state-${animState}${mainState ? ` main-${mainState}` : ''}${scene ? ` scene-${scene.kind}` : ''}${onClick ? ' clickable' : ''}${inspected ? ' inspected' : ''}`}
      style={{
        left: `${agent.position.x}%`,
        top: `${agent.position.y}%`,
        transform: 'translate(-50%, -100%)',
        zIndex: speaking ? SPEAKING_Z : zIndex ?? Math.round(agent.position.y),
      }}
      title={projectTag || main ? tooltip : undefined}
      data-main-state={mainState}
    >
      {effectSrc && <EffectBubble src={effectSrc} alt={agent.state} />}
      {badge && <div className={`effect-bubble effect-emoji ${badge.cls}`} role="img" aria-label={agent.statusText}>{badge.text}</div>}
      {mainState === 'compacting' && (
        <div className="char-wipe" aria-label={tr('ui.character.memoryWipe')}><span className="char-wipe-broom">🧹</span></div>
      )}

      {stateLabel ? (
        <div className={mainState === 'error' ? 'char-error' : `char-needs-you ${hardNeedsYou ? 'hard' : 'soft'}`}>{stateLabel}</div>
      ) : scene?.kind === 'shipping' ? (
        // The label names what ships (the target, else the project), so it stands in for the project tag
        <div className="char-scene">{scene.label ?? tr('ui.character.shipping')}</div>
      ) : projectTag && (
        <div className="char-project">{projectTag}</div>
      )}

      {agent.state === 'waiting' && (
        <div className="char-waiting">{tr('ui.character.waitingForDesk')}</div>
      )}

      {!!agent.unread && (
        <div className="char-unread" title={tr('ui.character.unread', { count: agent.unread })}>
          ✉ {agent.unread > 9 ? '9+' : agent.unread}
        </div>
      )}

      {bubbleText && (
        // The boss shouting a prompt (purple bubble); any other speaker keeps the plain one
        <SpeechBubble key={bubbleKey ?? undefined} text={bubbleText} isManager={agent.role === BOSS_ROLE} duration={BUBBLE_MS} />
      )}

      <div
        className="char-body-group"
        // The sprite alone takes the click (the wrapper stays pointer-events: none)
        onClick={onClick ? () => onClick(agent.id) : undefined}
        role={onClick ? 'button' : undefined}
        aria-label={onClick ? tr('ui.character.inspect', { name: agent.name }) : undefined}
        aria-pressed={onClick ? !!inspected : undefined}
        data-agent-id={agent.id}
      >
        <div className="char-shadow" />
        {/* The sprite and anything worn on it bob together: the animation is on the stack */}
        <div
          className="char-sprite-stack"
          style={{
            animationDelay: `${(agent.id.charCodeAt(0) * 0.37) % 3}s`,
            // PATCH (cohub): 皮肤帧/动画都是绝对定位的，stack 必须给出同高基准，脚锚才落在原位。
            ...(stackBox ? { height: stackBox.bodyHeight, width: stackBox.bodyWidth } : null),
          }}
        >
          {idleAnimated && idleHost ? React.createElement(idleHost, {
            clip: idleClip!, name: agent.name, color: agent.color,
            playing: assets?.motion !== false, state: agent.state,
            fallback: fallbackSprite,
          }) : fallbackSprite}
          {piece && onEyes && (
            <img
              src={piece.src}
              alt=""
              className="char-hat"
              style={{
                left: `${onEyes.left * 100}%`,
                top: `${onEyes.top * 100}%`,
                width: `${onEyes.width * 100}%`,
                // Why translate in the mask's own size: it puts the eye holes, not the corner, on the eyes
                transform: pieceTransform(onEyes, facingRight),
              }}
              draggable={false}
            />
          )}
          {piece && onHead && (
            <img
              src={piece.src}
              alt=""
              className="char-hat"
              style={{
                left: `${onHead.left * 100}%`,
                width: `${onHead.width * 100}%`,
                bottom: `${onHead.bottom * 100}%`,
                // Why: drawn for a head turned to the viewer's left; mirrored to
                // face right, and so its back stays at the back (hatMirrored)
                transform: pieceTransform(onHead, hatMirrored(piece, facingRight, facingAway)),
                // Why: a hat tilts about where it sits on the head
                transformOrigin: '50% 100%',
              }}
              draggable={false}
            />
          )}
          {/* A mask on a sprite with no eye data (a custom one): its top edge at the hair */}
          {head && piece?.kind === 'mask' && !onEyes && (
            <img
              src={piece.src}
              alt=""
              className="char-hat"
              style={{
                left: `${(head.x - (head.width * piece.scale) / 2) * 100}%`,
                width: `${head.width * piece.scale * 100}%`,
                top: `${(head.top + piece.offset) * 100}%`,
                transform: facingRight ? 'scaleX(-1)' : undefined,
              }}
              draggable={false}
            />
          )}
          {/* Prod is down: the prop this kind of agent grabs, held at the hand */}
          {prop && (
            <img
              src={prop}
              alt=""
              className={`char-prop${directionRef.current.endsWith('right') ? ' mirrored' : ''}`}
              draggable={false}
            />
          )}
        </div>
      </div>
    </div>
  )
}

// Why: the animation tick re-renders App up to 60 times a second while anyone
// walks; an agent whose object did not change keeps its previous render
export default React.memo(Character)
