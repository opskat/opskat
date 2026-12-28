import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { AsyncStatus } from "@/components/common/AsyncState";
import { errorMessage } from "@/lib/errorMessage";

/** 异步请求的加载状态，供 `<AsyncState status error onRetry>` 使用。 */
export interface ListLoad {
  status: AsyncStatus;
  error: string | null;
  /** 从头重试：收到响应前展示加载状态。 */
  reload: () => void;
}

/**
 * 挂载时拉取单个异步值。status 从 loading 起步，只有成功返回才切到 ready，
 * 避免读取失败时误把初始默认值展示为已保存配置；按递增序号丢弃过期响应，并在卸载时失效在途请求。
 */
export function useAsyncValue<T>(
  fetcher: () => Promise<T>,
  initialValue: T
): {
  value: T;
  setValue: Dispatch<SetStateAction<T>>;
  load: ListLoad;
  /** 就地刷新：请求期间保留当前已展示的值。 */
  refresh: () => void;
} {
  const [value, setValue] = useState<T>(initialValue);
  const [status, setStatus] = useState<AsyncStatus>("loading");
  const [error, setError] = useState<string | null>(null);
  const fetcherRef = useRef(fetcher);
  useEffect(() => {
    fetcherRef.current = fetcher;
  });
  const latestRef = useRef(0);

  const refresh = useCallback(() => {
    const request = ++latestRef.current;
    fetcherRef.current().then(
      (result) => {
        if (request !== latestRef.current) return;
        setValue(result);
        setError(null);
        setStatus("ready");
      },
      (e) => {
        if (request !== latestRef.current) return;
        setError(errorMessage(e));
        setStatus("error");
      }
    );
  }, []);

  useEffect(() => {
    refresh();
    return () => {
      latestRef.current += 1;
    };
  }, [refresh]);

  const reload = useCallback(() => {
    setStatus("loading");
    setError(null);
    refresh();
  }, [refresh]);

  return { value, setValue, load: { status, error, reload }, refresh };
}

/**
 * 挂载时拉取列表。status 从 loading 起步，仅在请求成功后切到 ready，
 * 避免读取失败被误当成空列表；仅采纳最新一次请求的响应，丢弃迟到的旧响应。
 */
export function useAsyncList<T>(fetcher: () => Promise<T[] | null | undefined>): {
  items: T[];
  setItems: (items: T[]) => void;
  load: ListLoad;
  /** 变更后重新拉取（如安装、切换开关等）：请求期间界面继续保留当前列表。 */
  refresh: () => void;
} {
  const { value, setValue, load, refresh } = useAsyncValue<T[]>(() => fetcher().then((list) => list || []), []);
  return { items: value, setItems: setValue, load, refresh };
}
