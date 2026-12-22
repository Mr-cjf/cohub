/**
 * 最小 React 18 ambient 声明（历史遗留，仅服务本仓 typecheck）。
 *
 * 背景：办公室客户端闭包（OfficeRoot / vendor）原先位于本包，以宿主单实例 external 的
 * 方式使用 React，而本包不安装 react；该闭包现已迁至独立包 dsh-cohub-office，
 * 本包生产源码当前不引用 react。这里仅保留原最小类型声明（createElement + 几个
 * hook + context），**不是**运行时 shim；新办公室代码的类型声明归 dsh-cohub-office 维护。
 */
declare module "react" {
  export type ReactNode = unknown;
  /**
   * 样式对象形状：仅需可赋值给 React 的 style prop（历史用法为皮肤帧与 sprite 层共用）。
   */
  export interface CSSProperties {
    [key: string]: string | number | undefined;
  }
  export interface ReactElement {
    type: unknown;
    props: Record<string, unknown>;
    key: string | null;
  }
  export type Key = string | number;
  export interface Attributes {
    key?: Key | null;
  }
  export interface ProviderProps<T> {
    value: T;
    children?: ReactNode;
  }
  export interface Context<T> {
    Provider: (props: ProviderProps<T>) => ReactNode;
    Consumer: unknown;
    _currentValue?: T;
  }
  export function createContext<T>(defaultValue: T): Context<T>;
  export function useContext<T>(context: Context<T>): T;
  export function createElement(
    type: unknown,
    props?: (Attributes & Record<string, unknown>) | null,
    ...children: ReactNode[]
  ): ReactElement;
  export function createElement(type: unknown, props?: (Attributes & Record<string, unknown>) | null, children?: ReactNode): ReactElement;
  export function useState<S>(initial: S | (() => S)): [S, (next: S | ((prev: S) => S)) => void];
  export function useRef<T>(initial: T): { current: T };
  export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
  export function useMemo<T>(factory: () => T, deps?: readonly unknown[]): T;
  export function useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T;
  export function memo<T>(component: T): T;
  export function useId(): string;
  export function useLayoutEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
  export function useReducer<S, A>(reducer: (state: S, action: A) => S, initial: S): [S, (action: A) => void];
  export function lazy<T>(factory: () => Promise<{ default: T }>): T;
  export function Suspense(props: { fallback?: ReactNode; children?: ReactNode }): ReactElement;
  export function isValidElement(value: unknown): boolean;
  export function useDeferredValue<T>(value: T): T;
  export const Children: {
    toArray(children: ReactNode): ReactNode[];
    map(children: ReactNode, fn: (child: ReactNode, index: number) => ReactNode): ReactNode[];
    only(children: ReactNode): ReactNode;
    count(children: ReactNode): number;
  };
  export function startTransition(fn: () => void): void;
  export function useSyncExternalStore<T>(
    subscribe: (onStoreChange: () => void) => () => void,
    getSnapshot: () => T,
    getServerSnapshot?: () => T,
  ): T;
  export const Fragment: unique symbol;
  export interface ReactDefaultExport {
    createElement: typeof createElement;
    createContext: typeof createContext;
    useState: typeof useState;
    useRef: typeof useRef;
    useEffect: typeof useEffect;
    useMemo: typeof useMemo;
    useCallback: typeof useCallback;
    useSyncExternalStore: typeof useSyncExternalStore;
    memo: <T>(component: T) => T;
    useId: () => string;
  }
  const defaultExport: ReactDefaultExport;
  export default defaultExport;
}

declare module "react/jsx-runtime" {
  export const Fragment: unknown;
  export function jsx(type: unknown, props: unknown, key?: unknown): unknown;
  export function jsxs(type: unknown, props: unknown, key?: unknown): unknown;
}

/** vendor 里用到 `import.meta.env`（Vite 语义），宿主构建时由打包器替换。 */
interface ImportMeta {
  readonly env: Record<string, string | undefined>;
}

/**
 * vendor .tsx 里写 `React.FC<Props>` / `React.ReactNode`（UMD 全局风格），
 * 这里给同名全局命名空间，避免把 vendor 组件改成 import 风格（上游文件保持原样）。
 */
declare namespace React {
  type ReactNode = unknown;
  type ReactElement = unknown;
  type ElementType = unknown;
  type CSSProperties = Record<string, string | number | undefined>;
  type Dispatch<A> = (value: A) => void;
  type SetStateAction<S> = S | ((prev: S) => S);
  type ImgHTMLAttributes<E = unknown> = Record<string, unknown> & {
    src?: string;
    alt?: string;
    key?: string | number;
    onLoad?: (event: { currentTarget: E }) => void;
    onError?: (event: { currentTarget: E }) => void;
  };
  interface FC<P = Record<string, unknown>> {
    (props: P): unknown;
  }
  interface PropsWithChildren<P> extends Record<string, unknown> {
    children?: ReactNode;
  }
  function memo<T>(component: T): T;
  function createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): ReactElement;
}

/** vendor .tsx 用 `jsx: react` 编译：需要 IntrinsicElements 才能标注 DOM 标签。 */
declare namespace JSX {
  type Element = unknown;
  interface ElementChildrenAttribute {
    children: unknown;
  }
  interface IntrinsicAttributes {
    key?: string | number | null;
  }
  interface IntrinsicElements {
    [tag: string]: Record<string, unknown>;
  }
}
