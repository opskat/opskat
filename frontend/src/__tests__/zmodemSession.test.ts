import { describe, it, expect, beforeEach, vi, type Mock } from "vitest";
import { createZmodemController } from "../components/terminal/zmodem/zmodemSession";
import { useSFTPStore } from "../stores/sftpStore";
import { useTerminalStore } from "../stores/terminalStore";
import { bytesToBase64 } from "../lib/terminalEncode";
import {
  ZmodemBeginDownload,
  ZmodemAppendChunk,
  ZmodemFinishDownload,
  ZmodemAbortDownload,
  ZmodemOpenUploadFiles,
  ZmodemPickUploadFiles,
  ZmodemReadChunk,
  ZmodemFinishUpload,
  ZmodemAbortUpload,
} from "../../wailsjs/go/ssh/SSH";
import { SFTPCancelTransfer } from "../../wailsjs/go/ssh/SSH";
import { notifySuccess } from "../lib/notify";

// 用可控的假 Sentry 捕获其 options，便于在测试里驱动 on_detect / to_terminal。
const hoisted = vi.hoisted(() => ({ sentryOpts: null as unknown as Record<string, (...a: unknown[]) => void> }));
vi.mock("zmodem.js", () => {
  class FakeSentry {
    consume = vi.fn();
    constructor(opts: Record<string, (...a: unknown[]) => void>) {
      hoisted.sentryOpts = opts;
    }
  }
  return { default: { Sentry: FakeSentry } };
});

vi.mock("../lib/notify", () => ({ notifySuccess: vi.fn(), notifyCopied: vi.fn() }));
vi.mock("../i18n", () => ({ default: { t: (k: string) => k } }));

const flush = () => new Promise((r) => setTimeout(r, 0));

// zmodem.js 固定按 8KB 切子包(zsession.js MAX_CHUNK_LENGTH)，每个子包回调一次 sender。
const SUBPACKET = 8192;
const MB = 1024 * 1024;

type WriteFn = (sessionId: string, dataB64: string) => Promise<void>;

function pseudoRandomBytes(n: number, seed = 7): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** write mock 收到的全部出站字节(按调用顺序解码拼接)。 */
function writtenBytes(write: Mock<WriteFn>): Uint8Array {
  return concatBytes(write.mock.calls.map((c) => b64ToBytes(c[1] as string)));
}

/** AppendChunk 收到的全部下载字节(按调用顺序解码拼接)。 */
function appendedBytes(): Uint8Array {
  return concatBytes(vi.mocked(ZmodemAppendChunk).mock.calls.map((c) => b64ToBytes(c[1])));
}

/** 按前端请求的 n 从内存文件切块，模拟后端 FileBridge.ReadChunk(读尽后返回空块 + eof)。 */
function serveUploadFile(file: Uint8Array) {
  let off = 0;
  vi.mocked(ZmodemReadChunk).mockImplementation(async (_id: string, n: number) => {
    if (off >= file.length) return { data: "", eof: true } as never;
    const slice = file.subarray(off, off + n);
    off += slice.length;
    return { data: bytesToBase64(slice), eof: false } as never;
  });
}

/** 与 zmodem.js 一致的 xfer：send 同步按 8KB 子包逐个回调 Sentry 的 sender。 */
function makeStreamingXfer() {
  return {
    send: vi.fn((bytes: Uint8Array) => {
      for (let i = 0; i < bytes.length; i += SUBPACKET) {
        hoisted.sentryOpts.sender(Array.from(bytes.subarray(i, i + SUBPACKET)));
      }
    }),
    end: vi.fn().mockResolvedValue(undefined),
  };
}

function startQueuedUpload(write: Mock<WriteFn>, file: { transferId: string; size: number }) {
  vi.mocked(ZmodemOpenUploadFiles).mockResolvedValue([
    { transferId: file.transferId, name: "big.bin", size: file.size, mtime: 0 },
  ] as never);
  const xfer = makeStreamingXfer();
  const session = makeSendSession();
  session.send_offer.mockResolvedValue(xfer);
  const controller = createZmodemController({ sessionId: "s1", write, toTerminal: vi.fn() });
  controller.queueUploadFiles(["/tmp/big.bin"]);
  hoisted.sentryOpts.on_detect({ confirm: () => session, deny: vi.fn() });
  return { session, xfer, controller };
}

function makeReceiveSession() {
  const handlers: Record<string, (arg?: unknown) => void> = {};
  return {
    type: "receive" as const,
    on: (ev: string, fn: (arg?: unknown) => void) => {
      handlers[ev] = fn;
    },
    start: vi.fn(),
    abort: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
    send_offer: vi.fn(),
    fire: (ev: string, arg?: unknown) => handlers[ev]?.(arg),
  };
}

function makeOffer(details: { name: string; size: number }) {
  const inputHandlers: Array<(p: number[]) => void> = [];
  let resolveAccept!: () => void;
  return {
    get_details: () => details,
    on: (ev: string, fn: (p: number[]) => void) => {
      if (ev === "input") inputHandlers.push(fn);
    },
    accept: vi.fn().mockImplementation(() => new Promise<void>((res) => (resolveAccept = res))),
    skip: vi.fn().mockResolvedValue(undefined),
    pushInput: (p: number[]) => inputHandlers.forEach((f) => f(p)),
    finishAccept: () => resolveAccept(),
  };
}

function makeSendSession() {
  return {
    type: "send" as const,
    on: vi.fn(),
    start: vi.fn(),
    abort: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
    send_offer: vi.fn(),
  };
}

function makeController() {
  return createZmodemController({
    sessionId: "s1",
    write: vi.fn().mockResolvedValue(undefined),
    toTerminal: vi.fn(),
  });
}

describe("zmodemSession controller", () => {
  beforeEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    hoisted.sentryOpts = null as unknown as Record<string, (...a: unknown[]) => void>;
    useSFTPStore.setState({ transfers: {}, fileManagerOpenTabs: {}, fileManagerPaths: {} });
    // resolveTarget 用 tabData 把 sessionId 反查 tabId。
    useTerminalStore.setState({ tabData: { tab1: { panes: { s1: { sessionId: "s1" } } } } } as never);
    // 各用例自定义的实现不得串到下一个用例。
    for (const fn of [ZmodemAppendChunk, ZmodemReadChunk, ZmodemFinishDownload, ZmodemFinishUpload]) {
      vi.mocked(fn)
        .mockReset()
        .mockResolvedValue(undefined as never);
    }
  });

  it("forwards bytes to the Sentry and routes Sentry's to_terminal to toTerminal", () => {
    const toTerminal = vi.fn();
    const ctrl = createZmodemController({ sessionId: "s1", write: vi.fn().mockResolvedValue(undefined), toTerminal });

    const bytes = new Uint8Array([1, 2, 3]);
    ctrl.consume(bytes);
    // consume 透传到假 Sentry。
    // (FakeSentry.consume 是实例方法 spy，无法直接取，但 to_terminal 路由可验)
    hoisted.sentryOpts.to_terminal([9, 9]);
    expect(toTerminal).toHaveBeenCalledWith(new Uint8Array([9, 9]));
  });

  it("on detect of a receive session: opens file manager and becomes active", () => {
    const ctrl = makeController();
    const session = makeReceiveSession();
    hoisted.sentryOpts.on_detect({ confirm: () => session, deny: vi.fn() });

    expect(ctrl.isActive()).toBe(true);
    expect(useSFTPStore.getState().fileManagerOpenTabs["tab1"]).toBe(true);
    expect(session.start).toHaveBeenCalled();
  });

  it("download: Begin → input→AppendChunk → accept→Finish → notify", async () => {
    vi.mocked(ZmodemBeginDownload).mockResolvedValue("z-1");
    makeController();
    const session = makeReceiveSession();
    hoisted.sentryOpts.on_detect({ confirm: () => session, deny: vi.fn() });

    const offer = makeOffer({ name: "a.bin", size: 6 });
    session.fire("offer", offer);
    await flush();

    expect(ZmodemBeginDownload).toHaveBeenCalledWith("s1", "a.bin", 6);
    // 进度订阅复用 sftpStore：store 里已建条目。
    expect(useSFTPStore.getState().transfers["z-1"]).toBeDefined();
    expect(useSFTPStore.getState().transfers["z-1"].direction).toBe("download");

    offer.pushInput([10, 20, 30]);
    offer.finishAccept();
    await flush();
    expect(ZmodemAppendChunk).toHaveBeenCalledWith("z-1", bytesToBase64(new Uint8Array([10, 20, 30])));
    expect(ZmodemFinishDownload).toHaveBeenCalledWith("z-1");
    expect(notifySuccess).toHaveBeenCalled();
  });

  it("download offer skipped when user cancels the save dialog", async () => {
    vi.mocked(ZmodemBeginDownload).mockResolvedValue(""); // 用户取消
    makeController();
    const session = makeReceiveSession();
    hoisted.sentryOpts.on_detect({ confirm: () => session, deny: vi.fn() });

    const offer = makeOffer({ name: "a.bin", size: 6 });
    session.fire("offer", offer);
    await flush();

    expect(offer.skip).toHaveBeenCalled();
    expect(ZmodemFinishDownload).not.toHaveBeenCalled();
  });

  it("cancel routing: registered ZMODEM transfer aborts the session, not SFTPCancelTransfer", async () => {
    vi.mocked(ZmodemBeginDownload).mockResolvedValue("z-1");
    makeController();
    const session = makeReceiveSession();
    hoisted.sentryOpts.on_detect({ confirm: () => session, deny: vi.fn() });
    const offer = makeOffer({ name: "a.bin", size: 6 });
    session.fire("offer", offer);
    await flush();

    useSFTPStore.getState().cancelTransfer("z-1");
    expect(session.abort).toHaveBeenCalled();
    expect(SFTPCancelTransfer).not.toHaveBeenCalled();

    // 未注册的 transferId 回落到 SFTP 默认取消。
    useSFTPStore.getState().cancelTransfer("sftp-x");
    expect(SFTPCancelTransfer).toHaveBeenCalledWith("sftp-x");
  });

  it("upload: pick → send_offer → ReadChunk loop → end → Finish", async () => {
    vi.mocked(ZmodemPickUploadFiles).mockResolvedValue([
      { transferId: "u-1", name: "f.txt", size: 3, mtime: 0 },
    ] as never);
    vi.mocked(ZmodemReadChunk)
      .mockResolvedValueOnce({ data: bytesToBase64(new Uint8Array([1, 2, 3])), eof: false } as never)
      .mockResolvedValueOnce({ data: "", eof: true } as never);

    const xfer = { send: vi.fn(), end: vi.fn().mockResolvedValue(undefined) };
    const session = makeSendSession();
    session.send_offer.mockResolvedValue(xfer);

    makeController();
    hoisted.sentryOpts.on_detect({ confirm: () => session, deny: vi.fn() });

    await vi.waitFor(() => expect(ZmodemFinishUpload).toHaveBeenCalledWith("u-1"));
    expect(session.send_offer).toHaveBeenCalledWith({ name: "f.txt", size: 3, mtime: undefined });
    expect(xfer.send).toHaveBeenCalledWith(new Uint8Array([1, 2, 3]));
    expect(xfer.end).toHaveBeenCalled();
    expect(useSFTPStore.getState().transfers["u-1"]?.direction).toBe("upload");
  });

  it("upload: queued drag files use OpenUploadFiles without opening picker", async () => {
    vi.mocked(ZmodemOpenUploadFiles).mockResolvedValue([
      { transferId: "u-2", name: "drag.txt", size: 2, mtime: 0 },
    ] as never);
    vi.mocked(ZmodemReadChunk)
      .mockResolvedValueOnce({ data: bytesToBase64(new Uint8Array([4, 5])), eof: false } as never)
      .mockResolvedValueOnce({ data: "", eof: true } as never);

    const xfer = { send: vi.fn(), end: vi.fn().mockResolvedValue(undefined) };
    const session = makeSendSession();
    session.send_offer.mockResolvedValue(xfer);

    const controller = makeController();
    controller.queueUploadFiles(["C:/tmp/drag.txt"]);
    hoisted.sentryOpts.on_detect({ confirm: () => session, deny: vi.fn() });

    await vi.waitFor(() => expect(ZmodemFinishUpload).toHaveBeenCalledWith("u-2"));
    expect(ZmodemOpenUploadFiles).toHaveBeenCalledWith("s1", ["C:/tmp/drag.txt"]);
    expect(ZmodemPickUploadFiles).not.toHaveBeenCalled();
    expect(session.send_offer).toHaveBeenCalledWith({ name: "drag.txt", size: 2, mtime: undefined });
    expect(xfer.send).toHaveBeenCalledWith(new Uint8Array([4, 5]));
    expect(xfer.end).toHaveBeenCalled();
    expect(useSFTPStore.getState().transfers["u-2"]?.direction).toBe("upload");
  });

  it("upload: expired drag queue falls back to the picker", async () => {
    vi.useFakeTimers();
    vi.mocked(ZmodemPickUploadFiles).mockResolvedValue([
      { transferId: "u-pick", name: "picked.txt", size: 0, mtime: 0 },
    ] as never);
    const session = makeSendSession();
    session.send_offer.mockResolvedValue(undefined);

    const controller = makeController();
    controller.queueUploadFiles(["C:/tmp/stale.txt"]);
    vi.advanceTimersByTime(10_001);
    hoisted.sentryOpts.on_detect({ confirm: () => session, deny: vi.fn() });

    await vi.waitFor(() => expect(ZmodemPickUploadFiles).toHaveBeenCalledWith("s1"));
    expect(ZmodemOpenUploadFiles).not.toHaveBeenCalled();
  });

  it("sender coalesces the protocol bytes of one synchronous burst into a single ordered write", async () => {
    // 出站字节的跨调用保序在 transport 层(orderedBySession)统一处理，见 orderedQueue.test.ts；
    // 这里验 sender 把同一轮同步产出的子包合并成一次 write，且字节顺序不变。
    const write = vi.fn().mockResolvedValue(undefined);
    createZmodemController({ sessionId: "s1", write, toTerminal: vi.fn() });

    hoisted.sentryOpts.sender([1]);
    hoisted.sentryOpts.sender([2, 3]);
    await Promise.resolve();

    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith("s1", bytesToBase64(new Uint8Array([1, 2, 3])));
  });

  it("download serializes AppendChunk so the local file keeps received order", async () => {
    vi.mocked(ZmodemBeginDownload).mockResolvedValue("z-ord");
    let resolveAppend!: () => void;
    vi.mocked(ZmodemAppendChunk)
      .mockImplementationOnce(() => new Promise<void>((res) => (resolveAppend = res)))
      .mockResolvedValue(undefined as never);
    makeController();
    const session = makeReceiveSession();
    hoisted.sentryOpts.on_detect({ confirm: () => session, deny: vi.fn() });
    const file = pseudoRandomBytes(MB);
    const offer = makeOffer({ name: "a.bin", size: file.length });
    session.fire("offer", offer);
    await flush();

    for (let i = 0; i < file.length; i += SUBPACKET) offer.pushInput(Array.from(file.subarray(i, i + SUBPACKET)));
    await flush();

    // 后续批次在第一批 AppendChunk resolve 前不得发起。
    expect(ZmodemAppendChunk).toHaveBeenCalledTimes(1);

    resolveAppend();
    offer.finishAccept();
    await vi.waitFor(() => expect(ZmodemFinishDownload).toHaveBeenCalledWith("z-ord"));
    expect(sameBytes(appendedBytes(), file)).toBe(true);
  });

  it("upload cancel interrupts the remote rz process", async () => {
    vi.mocked(ZmodemOpenUploadFiles).mockResolvedValue([
      { transferId: "u-cancel", name: "drag.txt", size: 2, mtime: 0 },
    ] as never);

    const xfer = { send: vi.fn(), end: vi.fn().mockResolvedValue(undefined) };
    const session = makeSendSession();
    session.send_offer.mockResolvedValue(xfer);
    const write = vi.fn().mockResolvedValue(undefined);
    const controller = createZmodemController({ sessionId: "s1", write, toTerminal: vi.fn() });

    controller.queueUploadFiles(["C:/tmp/drag.txt"]);
    hoisted.sentryOpts.on_detect({ confirm: () => session, deny: vi.fn() });

    await vi.waitFor(() => expect(useSFTPStore.getState().transfers["u-cancel"]).toBeDefined());
    useSFTPStore.getState().cancelTransfer("u-cancel");

    expect(session.abort).toHaveBeenCalled();
    expect(write).toHaveBeenCalledWith("s1", bytesToBase64(new Uint8Array([3])));
  });

  it("upload: a 1 MB file goes out in a few WriteSSH calls, byte-identical and in order", async () => {
    const file = pseudoRandomBytes(MB);
    serveUploadFile(file);
    const write = vi.fn<WriteFn>().mockResolvedValue(undefined);
    startQueuedUpload(write, { transferId: "u-big", size: file.length });

    await vi.waitFor(() => expect(ZmodemFinishUpload).toHaveBeenCalledWith("u-big"));
    // 逐子包写是 128 次 WriteSSH、129 次 ReadChunk。
    expect(write.mock.calls.length).toBeLessThanOrEqual(8);
    expect(vi.mocked(ZmodemReadChunk).mock.calls.length).toBeLessThanOrEqual(9);
    expect(sameBytes(writtenBytes(write), file)).toBe(true);
  });

  it("upload: the next chunk is not read until the previous batch's write has resolved", async () => {
    const file = pseudoRandomBytes(MB);
    serveUploadFile(file);
    const pending: Array<() => void> = [];
    const write = vi.fn<WriteFn>(() => new Promise<void>((res) => pending.push(res)));
    startQueuedUpload(write, { transferId: "u-bp", size: file.length });

    await vi.waitFor(() => expect(write).toHaveBeenCalled());
    await flush();
    await flush();
    expect(ZmodemReadChunk).toHaveBeenCalledTimes(1);

    pending.splice(0).forEach((res) => res());
    await vi.waitFor(() => expect(ZmodemReadChunk).toHaveBeenCalledTimes(2));
  });

  it("upload: a failed write aborts the upload instead of reporting completion", async () => {
    const file = pseudoRandomBytes(64 * 1024);
    serveUploadFile(file);
    const write = vi.fn<WriteFn>().mockRejectedValue(new Error("session closed"));
    startQueuedUpload(write, { transferId: "u-fail", size: file.length });

    await vi.waitFor(() => expect(ZmodemAbortUpload).toHaveBeenCalledWith("u-fail"));
    expect(ZmodemFinishUpload).not.toHaveBeenCalled();
    expect(notifySuccess).not.toHaveBeenCalled();
  });

  it("abort: the cancel sequence reaches the remote before the Ctrl-C interrupt", async () => {
    const write = vi.fn<WriteFn>().mockResolvedValue(undefined);
    vi.mocked(ZmodemReadChunk).mockImplementation(() => new Promise(() => undefined));
    const { session } = startQueuedUpload(write, { transferId: "u-abort", size: 10 });
    const cancelSeq = [24, 24, 24, 24, 24, 8, 8, 8, 8, 8];
    session.abort.mockImplementation(() => hoisted.sentryOpts.sender(cancelSeq));

    await vi.waitFor(() => expect(useSFTPStore.getState().transfers["u-abort"]).toBeDefined());
    useSFTPStore.getState().cancelTransfer("u-abort");
    await flush();

    expect(Array.from(writtenBytes(write))).toEqual([...cancelSeq, 3]);
  });

  it("download: 1 MB of 8 KB subpackets is appended in a few calls, byte-identical", async () => {
    vi.mocked(ZmodemBeginDownload).mockResolvedValue("z-big");
    makeController();
    const session = makeReceiveSession();
    hoisted.sentryOpts.on_detect({ confirm: () => session, deny: vi.fn() });
    const file = pseudoRandomBytes(MB, 11);
    const offer = makeOffer({ name: "big.bin", size: file.length });
    session.fire("offer", offer);
    await flush();

    // 终端入站按 32KB 一批到达(streambatch)，每批喂给 Sentry 产出 4 个子包。
    for (let i = 0; i < file.length; i += SUBPACKET) {
      offer.pushInput(Array.from(file.subarray(i, i + SUBPACKET)));
      if ((i / SUBPACKET) % 4 === 3) await Promise.resolve();
    }
    offer.finishAccept();

    await vi.waitFor(() => expect(ZmodemFinishDownload).toHaveBeenCalledWith("z-big"));
    // 逐子包写是 128 次 AppendChunk。
    expect(vi.mocked(ZmodemAppendChunk).mock.calls.length).toBeLessThanOrEqual(5);
    expect(sameBytes(appendedBytes(), file)).toBe(true);
  });

  it("download: completion waits for the final buffered bytes to be written", async () => {
    vi.mocked(ZmodemBeginDownload).mockResolvedValue("z-tail");
    let resolveAppend!: () => void;
    vi.mocked(ZmodemAppendChunk).mockImplementation(() => new Promise<void>((res) => (resolveAppend = res)));
    makeController();
    const session = makeReceiveSession();
    hoisted.sentryOpts.on_detect({ confirm: () => session, deny: vi.fn() });
    const offer = makeOffer({ name: "tail.bin", size: 3 });
    session.fire("offer", offer);
    await flush();

    offer.pushInput([7, 8, 9]);
    offer.finishAccept();
    await flush();

    expect(ZmodemAppendChunk).toHaveBeenCalledWith("z-tail", bytesToBase64(new Uint8Array([7, 8, 9])));
    expect(ZmodemFinishDownload).not.toHaveBeenCalled();
    expect(notifySuccess).not.toHaveBeenCalled();

    resolveAppend();
    await vi.waitFor(() => expect(ZmodemFinishDownload).toHaveBeenCalledWith("z-tail"));
    expect(notifySuccess).toHaveBeenCalled();
  });

  it("download: a slow trickle is still written out periodically so progress keeps moving", async () => {
    vi.useFakeTimers();
    vi.mocked(ZmodemBeginDownload).mockResolvedValue("z-slow");
    makeController();
    const session = makeReceiveSession();
    hoisted.sentryOpts.on_detect({ confirm: () => session, deny: vi.fn() });
    const offer = makeOffer({ name: "slow.bin", size: 1000 });
    session.fire("offer", offer);
    await vi.advanceTimersByTimeAsync(0);

    offer.pushInput([1, 2, 3]);
    await vi.advanceTimersByTimeAsync(1000);

    expect(ZmodemAppendChunk).toHaveBeenCalledWith("z-slow", bytesToBase64(new Uint8Array([1, 2, 3])));
    expect(ZmodemFinishDownload).not.toHaveBeenCalled();
  });

  it("download abort deletes the partial file and drops bytes not yet written", async () => {
    vi.useFakeTimers();
    vi.mocked(ZmodemBeginDownload).mockResolvedValue("z-abort");
    makeController();
    const session = makeReceiveSession();
    hoisted.sentryOpts.on_detect({ confirm: () => session, deny: vi.fn() });
    const offer = makeOffer({ name: "abort.bin", size: 1000 });
    session.fire("offer", offer);
    await vi.advanceTimersByTimeAsync(0);

    offer.pushInput([1, 2, 3]);
    useSFTPStore.getState().cancelTransfer("z-abort");
    await vi.advanceTimersByTimeAsync(1000);

    expect(session.abort).toHaveBeenCalled();
    expect(ZmodemAbortDownload).toHaveBeenCalledWith("z-abort");
    expect(ZmodemAppendChunk).not.toHaveBeenCalled();
    expect(ZmodemFinishDownload).not.toHaveBeenCalled();
  });
});
