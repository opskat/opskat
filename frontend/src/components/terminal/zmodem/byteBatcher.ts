// 字节合并器：把高频的小段字节攒成一段再交给 sink，减少跨 Wails 边界的 IPC 次数。
//
// zmodem.js 固定按 8KB 切子包、每个子包回调一次，若逐段过边界，每 8KB 就是一次 base64
// 编解码 + 一次 IPC。合并后按「调度时机 / 字节上限 / 显式 flush」三者先到者整段下发，
// 字节顺序与内容不变。sink 的调用顺序即 push 的顺序；sink 自身负责跨调用保序(如 orderedQueue)。
export interface ByteBatcher {
  /** 追加一段字节；累计达到 maxBytes 时立即下发。 */
  push(octets: Uint8Array | number[]): void;
  /** 立即下发已缓冲的字节；返回最近一次下发的 promise(缓冲为空时即上一次的)。 */
  flush(): Promise<void>;
  /** 丢弃尚未下发的字节并取消调度(中止时用，已下发的不受影响)。 */
  discard(): void;
}

export interface ByteBatcherOptions {
  /** 缓冲达到该字节数即下发。 */
  maxBytes: number;
  /** 首段字节入缓冲后多久自动下发："microtask" 即本轮同步代码结束后，数字为毫秒。 */
  delay: "microtask" | number;
  /** 自动下发(无人 await)时的错误出口；显式 flush 的调用方仍会收到 reject。 */
  onError: (e: unknown) => void;
}

export function createByteBatcher(sink: (bytes: Uint8Array) => Promise<void>, opts: ByteBatcherOptions): ByteBatcher {
  let parts: Uint8Array[] = [];
  let size = 0;
  // 调度代数：flush/discard 后自增，令已排上的 microtask/定时器失效。
  let generation = 0;
  let scheduled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let last: Promise<void> = Promise.resolve();

  function cancelSchedule() {
    generation++;
    scheduled = false;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function issue(): Promise<void> {
    if (size === 0) return last;
    const out = new Uint8Array(size);
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.length;
    }
    parts = [];
    size = 0;
    cancelSchedule();
    last = sink(out);
    last.catch(opts.onError);
    return last;
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    const gen = generation;
    const run = () => {
      if (gen === generation) issue();
    };
    if (opts.delay === "microtask") queueMicrotask(run);
    else timer = setTimeout(run, opts.delay);
  }

  return {
    push(octets) {
      if (octets.length === 0) return;
      // number[] 转成新的 Uint8Array 即是拷贝；Uint8Array 按引用持有，调用方在下发前不得改写。
      parts.push(octets instanceof Uint8Array ? octets : new Uint8Array(octets));
      size += octets.length;
      if (size >= opts.maxBytes) issue();
      else schedule();
    },
    flush: issue,
    discard() {
      parts = [];
      size = 0;
      cancelSchedule();
    },
  };
}
