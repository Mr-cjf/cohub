import { useEffect, useState } from "react";

/** 只接受完整解码的图片；失败有限重试，恢复网络/回到页面时可再试。 */
export function useDecodedImages(urls: string[]): ReadonlyMap<string, string> {
  const key = JSON.stringify([...new Set(urls)].sort());
  const [decoded, setDecoded] = useState<ReadonlyMap<string, string>>(() => new Map());
  useEffect(() => {
    let disposed = false;
    const images = new Set<HTMLImageElement>();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const pending = new Set<string>();
    const good = new Map<string, string>();
    const sources: string[] = JSON.parse(key);
    setDecoded(new Map());
    const probe = (url: string, attempt = 0) => {
      if (disposed || pending.has(url) || good.has(url)) return;
      pending.add(url);
      const image = new Image(); images.add(image);
      const source = attempt === 0 ? url : `${url}${url.includes("?") ? "&" : "?"}cohubRetry=${Date.now()}-${attempt}`;
      const finish = (ok: boolean) => {
        if (!images.delete(image)) return;
        image.onload = null; image.onerror = null; pending.delete(url);
        if (disposed) return;
        if (ok) { good.set(url, source); setDecoded(new Map(good)); }
        else if (attempt < 5) {
          const timer = setTimeout(() => { timers.delete(timer); probe(url, attempt + 1); }, 3000);
          timers.add(timer);
        }
      };
      image.onerror = () => finish(false);
      image.onload = async () => {
        try {
          await image.decode();
          finish(image.naturalWidth > 0 && image.naturalHeight > 0);
        } catch { finish(false); }
      };
      image.src = source;
    };
    const retry = () => sources.forEach(url => probe(url, 1));
    sources.forEach(url => probe(url));
    window.addEventListener("online", retry); window.addEventListener("focus", retry);
    return () => {
      disposed = true;
      timers.forEach(clearTimeout);
      images.forEach(image => { image.onload = null; image.onerror = null; });
      window.removeEventListener("online", retry); window.removeEventListener("focus", retry);
    };
  }, [key]);
  return decoded;
}
