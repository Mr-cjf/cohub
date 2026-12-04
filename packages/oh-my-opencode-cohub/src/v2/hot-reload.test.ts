// Bun 运行时全局注入 describe/test/expect（项目未安装 @types/bun）
declare function describe(name: string, fn: () => void): void;
declare function test(name: string, fn: () => void | Promise<void>): void;
interface ExpectResult {
  toBe(v: unknown): void;
  toEqual(v: unknown): void;
  toBeUndefined(): void;
  toBeTruthy(): void;
  toHaveLength(n: number): void;
  toContain(v: unknown): void;
}
declare function expect(actual: unknown): ExpectResult;

import { watchConfigFiles, DEFAULT_DEBOUNCE_MS, type WatchImpl } from './hot-reload';

interface FakeWatcher {
  dir: string;
  listener: (eventType: string, filename: string | null) => void;
  closed: boolean;
}

/** 极简 fake fs.watch：把 listener 存起来由测试手动触发 */
function createFakeWatch(): {
  watchImpl: WatchImpl;
  watchers: FakeWatcher[];
  emit: (dir: string, filename: string | null, eventType?: string) => void;
} {
  const watchers: FakeWatcher[] = [];
  const watchImpl: WatchImpl = (dir, _options, listener) => {
    const entry: FakeWatcher = { dir, listener, closed: false };
    watchers.push(entry);
    return {
      close(): void {
        entry.closed = true;
      },
    };
  };
  const emit = (dir: string, filename: string | null, eventType = 'change'): void => {
    for (const w of watchers) {
      if (w.dir === dir && !w.closed) w.listener(eventType, filename);
    }
  };
  return { watchImpl, watchers, emit };
}

/** 内存文件系统：path → 内容（undefined 表示不存在） */
function createMemoryFs(initial: Record<string, string | undefined> = {}): {
  readImpl: (file: string) => string | undefined;
  write: (file: string, content: string | undefined) => void;
} {
  const store = new Map<string, string | undefined>(Object.entries(initial));
  return {
    readImpl: (file: string): string | undefined => store.get(file),
    write: (file: string, content: string | undefined): void => {
      store.set(file, content);
    },
  };
}

/** 等待去抖窗口过去（去抖 10ms，留足余量） */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const USER_FILE = '/home/u/.config/opencode/oh-my-opencode-cohub.json';
const PROJECT_FILE = '/work/proj/.opencode/oh-my-opencode-cohub.json';

describe('watchConfigFiles', () => {
  test('默认去抖常量是 200ms', () => {
    expect(DEFAULT_DEBOUNCE_MS).toBe(200);
  });

  test('同目录多文件共用一个 watcher', () => {
    const fake = createFakeWatch();
    const mem = createMemoryFs();
    const handle = watchConfigFiles({
      files: [USER_FILE, PROJECT_FILE],
      onChange: () => {},
      watchImpl: fake.watchImpl,
      readImpl: mem.readImpl,
    });
    // 两个文件分属两个目录 → 两个 watcher
    expect(fake.watchers).toHaveLength(2);
    expect(handle.watchedDirectories()).toHaveLength(2);
    handle.close();
  });

  test('内容真的变了才回调', async () => {
    const fake = createFakeWatch();
    const mem = createMemoryFs({ [USER_FILE]: '{"agents":{}}' });
    const seen: string[] = [];
    const handle = watchConfigFiles({
      files: [USER_FILE],
      debounceMs: 10,
      onChange: (file) => seen.push(file),
      watchImpl: fake.watchImpl,
      readImpl: mem.readImpl,
    });

    // 只 touch 不改内容 → 不回调
    fake.emit('/home/u/.config/opencode', 'oh-my-opencode-cohub.json');
    await sleep(40);
    expect(seen).toHaveLength(0);

    // 真正改内容 → 回调一次
    mem.write(USER_FILE, '{"agents":{"co-fixer":{"model":"a/b"}}}');
    fake.emit('/home/u/.config/opencode', 'oh-my-opencode-cohub.json');
    await sleep(40);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(USER_FILE);
    handle.close();
  });

  test('一次保存的多个事件被去抖合并为一次回调', async () => {
    const fake = createFakeWatch();
    const mem = createMemoryFs({ [USER_FILE]: 'v1' });
    const seen: string[] = [];
    const handle = watchConfigFiles({
      files: [USER_FILE],
      debounceMs: 20,
      onChange: (file) => seen.push(file),
      watchImpl: fake.watchImpl,
      readImpl: mem.readImpl,
    });

    mem.write(USER_FILE, 'v2');
    fake.emit('/home/u/.config/opencode', 'oh-my-opencode-cohub.json', 'rename');
    fake.emit('/home/u/.config/opencode', 'oh-my-opencode-cohub.json', 'change');
    fake.emit('/home/u/.config/opencode', 'oh-my-opencode-cohub.json', 'change');
    await sleep(60);
    expect(seen).toHaveLength(1);
    handle.close();
  });

  test('文件不存在时首次创建也能接住', async () => {
    const fake = createFakeWatch();
    const mem = createMemoryFs({});
    const seen: string[] = [];
    const handle = watchConfigFiles({
      files: [USER_FILE],
      debounceMs: 10,
      onChange: (file) => seen.push(file),
      watchImpl: fake.watchImpl,
      readImpl: mem.readImpl,
    });

    mem.write(USER_FILE, '{"agents":{}}');
    fake.emit('/home/u/.config/opencode', 'oh-my-opencode-cohub.json', 'rename');
    await sleep(40);
    expect(seen).toHaveLength(1);
    handle.close();
  });

  test('filename 为 null 时保守复查该目录全部目标文件', async () => {
    const fake = createFakeWatch();
    const mem = createMemoryFs({ [USER_FILE]: '{"a":1}' });
    const seen: string[] = [];
    const handle = watchConfigFiles({
      files: [USER_FILE],
      debounceMs: 10,
      onChange: (file) => seen.push(file),
      watchImpl: fake.watchImpl,
      readImpl: mem.readImpl,
    });

    mem.write(USER_FILE, '{"a":2}');
    fake.emit('/home/u/.config/opencode', null);
    await sleep(40);
    expect(seen).toHaveLength(1);
    handle.close();
  });

  test('不相关的文件名被忽略', async () => {
    const fake = createFakeWatch();
    const mem = createMemoryFs({ [USER_FILE]: 'v1' });
    const seen: string[] = [];
    const handle = watchConfigFiles({
      files: [USER_FILE],
      debounceMs: 10,
      onChange: (file) => seen.push(file),
      watchImpl: fake.watchImpl,
      readImpl: mem.readImpl,
    });

    mem.write(USER_FILE, 'v2');
    fake.emit('/home/u/.config/opencode', 'other-file.json');
    await sleep(40);
    expect(seen).toHaveLength(0);
    handle.close();
  });

  test('目录监听失败（如项目级 .opencode 不存在）只诊断不抛错', () => {
    const messages: string[] = [];
    const watchImpl: WatchImpl = (dir) => {
      if (dir.includes('/work/proj')) throw new Error('ENOENT');
      return { close: () => {} };
    };
    const mem = createMemoryFs();
    const handle = watchConfigFiles({
      files: [USER_FILE, PROJECT_FILE],
      onChange: () => {},
      onDiag: (m) => messages.push(m),
      watchImpl,
      readImpl: mem.readImpl,
    });
    // 用户级目录监听成功，项目级失败
    expect(handle.watchedDirectories()).toHaveLength(1);
    expect(messages.some((m) => m.includes('无法监听配置目录'))).toBe(true);
    handle.close();
  });

  test('onChange 抛错不会打死监听，后续变更仍能收到', async () => {
    const fake = createFakeWatch();
    const mem = createMemoryFs({ [USER_FILE]: 'v1' });
    let calls = 0;
    const handle = watchConfigFiles({
      files: [USER_FILE],
      debounceMs: 10,
      onChange: () => {
        calls += 1;
        if (calls === 1) throw new Error('boom');
      },
      watchImpl: fake.watchImpl,
      readImpl: mem.readImpl,
    });

    mem.write(USER_FILE, 'v2');
    fake.emit('/home/u/.config/opencode', 'oh-my-opencode-cohub.json');
    await sleep(40);
    expect(calls).toBe(1);

    mem.write(USER_FILE, 'v3');
    fake.emit('/home/u/.config/opencode', 'oh-my-opencode-cohub.json');
    await sleep(40);
    expect(calls).toBe(2);
    handle.close();
  });

  test('close 之后不再回调，且 watcher 被关闭', async () => {
    const fake = createFakeWatch();
    const mem = createMemoryFs({ [USER_FILE]: 'v1' });
    const seen: string[] = [];
    const handle = watchConfigFiles({
      files: [USER_FILE],
      debounceMs: 10,
      onChange: (file) => seen.push(file),
      watchImpl: fake.watchImpl,
      readImpl: mem.readImpl,
    });

    handle.close();
    expect(fake.watchers[0].closed).toBe(true);

    mem.write(USER_FILE, 'v2');
    fake.emit('/home/u/.config/opencode', 'oh-my-opencode-cohub.json');
    await sleep(40);
    expect(seen).toHaveLength(0);
    // 重复 close 幂等
    handle.close();
    expect(handle.watchedDirectories()).toHaveLength(0);
  });

  test('close 会取消未触发的去抖定时器', async () => {
    const fake = createFakeWatch();
    const mem = createMemoryFs({ [USER_FILE]: 'v1' });
    const seen: string[] = [];
    const handle = watchConfigFiles({
      files: [USER_FILE],
      debounceMs: 30,
      onChange: (file) => seen.push(file),
      watchImpl: fake.watchImpl,
      readImpl: mem.readImpl,
    });

    mem.write(USER_FILE, 'v2');
    fake.emit('/home/u/.config/opencode', 'oh-my-opencode-cohub.json');
    handle.close();
    await sleep(60);
    expect(seen).toHaveLength(0);
  });
});
