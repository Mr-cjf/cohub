/**
 * 配置热重载：监听 cohub 自有配置文件，变化时通知调用方刷新。
 *
 * 为什么需要这个模块：`oh-my-opencode-cohub.json` **不是** OpenCode 的配置文档
 * （宿主只把 `opencode.json` / `opencode.jsonc` 当配置输入，见 `config/discovery.ts`
 * 的 `names`），因此宿主既不会监听它，也不会在它变化时重建插件。结果是改完模型
 * 必须 `opencode reload` 甚至重启服务才生效。
 *
 * 这里补上「监听 + 去抖 + 内容比较」这一层，把「文件变了」的事实交给入口层，
 * 由入口层重读配置并 `ctx.agent.reload()` 让 transform 重放。
 *
 * 设计约束：
 * - **监听目录而非文件**：编辑器保存常用「写临时文件 + rename」替换目标文件，
 *   直接 watch 文件会在替换后失去句柄；且配置文件可能尚不存在（首次创建要能接住）。
 * - **内容比较**：编辑器可能只 touch 不改变内容，无谓的 reload 会打断正在跑的选题，
 *   所以只有内容真的变了才回调。
 * - **去抖**：一次保存常触发多个事件（rename + change），合并成一次回调。
 * - 本模块**不 import 宿主包**，也不读配置内容，只负责「变了」这个信号，
 *   因此可以脱离 OpenCode 单独单测（`fs` 行为可注入）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** 默认去抖窗口：编辑器一次保存通常触发 2~3 个事件，200ms 足够合并 */
export const DEFAULT_DEBOUNCE_MS = 200;

/** 监听句柄；调用方在插件卸载时关闭 */
export interface ConfigWatchHandle {
  close(): void;
  /** 当前实际生效的监听目录（诊断/测试用） */
  watchedDirectories(): string[];
}

/** `fs.watch` 的最小依赖面，便于注入替身 */
export type WatchImpl = (
  dir: string,
  options: { persistent?: boolean },
  listener: (eventType: string, filename: string | null) => void,
) => { close(): void };

export interface WatchConfigFilesOptions {
  /** 需要监听的配置文件绝对路径（可含尚不存在的文件） */
  files: string[];
  /** 文件内容变化（去抖 + 比较后）回调，参数是变化的文件绝对路径 */
  onChange: (file: string) => void;
  /** 去抖窗口，默认 {@link DEFAULT_DEBOUNCE_MS} */
  debounceMs?: number;
  /** 诊断输出（默认丢弃） */
  onDiag?: (message: string) => void;
  /** 注入 watch 实现，默认 `fs.watch` */
  watchImpl?: WatchImpl;
  /** 注入读取实现，默认 `fs.readFileSync(utf-8)`；文件不存在时返回 undefined */
  readImpl?: (file: string) => string | undefined;
}

function defaultRead(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf-8');
  } catch {
    return undefined;
  }
}

/**
 * 开始监听配置文件。
 *
 * 同一个目录下的多个文件共用一个 watcher（减少句柄）；目录不存在时跳过该组并
 * 通过 `onDiag` 说明原因——项目级 `.opencode/` 目录很常见地并不存在。
 */
export function watchConfigFiles(options: WatchConfigFilesOptions): ConfigWatchHandle {
  const { files, onChange } = options;
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const diag = options.onDiag ?? (() => {});
  const watchImpl: WatchImpl = options.watchImpl ?? (fs.watch as unknown as WatchImpl);
  const readImpl = options.readImpl ?? defaultRead;

  /**
   * 目录 → (文件名 → 调用方传入的原始绝对路径)。
   *
   * 记原始路径而不是用 `path.join(dir, filename)` 重新拼：一来保住调用方的写法
   * （Windows 上 join 会把正斜杠换成反斜杠，导致与 `lastContent` 的键对不上），
   * 二来跨平台路径分隔符混用时也不会错配。
   */
  const byDirectory = new Map<string, Map<string, string>>();
  for (const file of files) {
    if (!file) continue;
    const dir = path.dirname(file);
    const names = byDirectory.get(dir) ?? new Map<string, string>();
    names.set(path.basename(file), file);
    byDirectory.set(dir, names);
  }

  // 基线内容：只有相对基线真的变了才回调，避免启动后的瞬时事件造成空转
  const lastContent = new Map<string, string | undefined>();
  for (const file of files) {
    if (file) lastContent.set(file, readImpl(file));
  }

  const watchers: Array<{ close(): void }> = [];
  const watched: string[] = [];
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let closed = false;

  const flush = (file: string): void => {
    if (closed) return;
    const next = readImpl(file);
    const previous = lastContent.get(file);
    if (next === previous) {
      diag(`配置内容未变，跳过: ${file}`);
      return;
    }
    lastContent.set(file, next);
    diag(`配置内容变化: ${file}`);
    try {
      onChange(file);
    } catch (error) {
      // 回调失败不能拖垮监听：否则用户改错一次就再也收不到后续更新
      diag(`配置变更回调失败: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const schedule = (file: string): void => {
    const pending = timers.get(file);
    if (pending) clearTimeout(pending);
    const timer = setTimeout(() => {
      timers.delete(file);
      flush(file);
    }, debounceMs);
    // 监听器不应阻止宿主进程退出
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    timers.set(file, timer);
  };

  for (const [dir, names] of byDirectory) {
    try {
      const watcher = watchImpl(dir, { persistent: false }, (_eventType, filename) => {
        if (closed) return;
        // filename 在部分平台/场景为 null，此时保守地复查该目录下的全部目标文件
        const candidates: string[] = [];
        if (typeof filename === 'string' && filename.length > 0) {
          // 某些平台给的是相对路径而非裸文件名，取 basename 再比对
          const hit = names.get(path.basename(filename));
          if (hit) candidates.push(hit);
        } else {
          for (const file of names.values()) candidates.push(file);
        }
        for (const file of candidates) schedule(file);
      });
      watchers.push(watcher);
      watched.push(dir);
      diag(`已监听配置目录: ${dir} (${[...names.keys()].join(', ')})`);
    } catch (error) {
      // 目录不存在是正常情况（项目级 .opencode/ 常常没有），不算失败
      diag(
        `无法监听配置目录，跳过: ${dir}（${error instanceof Error ? error.message : String(error)}）`,
      );
    }
  }

  return {
    close(): void {
      if (closed) return;
      closed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      for (const watcher of watchers) {
        try {
          watcher.close();
        } catch {
          // 关闭失败不影响其他 watcher 释放
        }
      }
      watchers.length = 0;
      watched.length = 0;
    },
    watchedDirectories(): string[] {
      return [...watched];
    },
  };
}
