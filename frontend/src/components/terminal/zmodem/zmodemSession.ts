import Zmodem, { type ZmodemSentry, type ZmodemDetection, type ZmodemSession, type ZmodemOffer } from "zmodem.js";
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
} from "../../../../wailsjs/go/ssh/SSH";
import { bytesToBase64 } from "@/lib/terminalEncode";
import { createOrderedQueue } from "@/lib/orderedQueue";
import { createByteBatcher } from "./byteBatcher";
import { useSFTPStore, type SFTPTransferTarget } from "@/stores/sftpStore";
import { useTerminalStore } from "@/stores/terminalStore";
import { notifySuccess } from "@/lib/notify";
import i18n from "@/i18n";

// 瓶颈在跨 Wails 边界的 base64 + IPC 次数，而 zmodem.js 固定按 8KB 切子包、每个子包回调一次。
// 上传每次从后端读一大块，其产出的全部子包合并成一次 WriteSSH；下载把连续子包攒够再落盘。
// 上传有背压(上一批写完才读下一块)，在途内存约为 一块 + 一批。
const UPLOAD_CHUNK = 256 * 1024;
// 出站合并上限：留足 ZDLE 转义与子包头的膨胀余量，保证一块读入的子包通常一次写完。
const OUTBOUND_FLUSH_BYTES = 512 * 1024;
const DOWNLOAD_FLUSH_BYTES = 256 * 1024;
// 慢速下载时也按此间隔落盘，进度不至于长时间停滞。
const DOWNLOAD_FLUSH_DELAY_MS = 200;
const QUEUED_UPLOAD_TTL_MS = 10_000;

export interface ZmodemController {
  /** 把一段终端入站字节喂给 Sentry：非 ZMODEM 透传到终端，ZMODEM 帧被截获驱动协议。 */
  consume: (bytes: Uint8Array) => void;
  /** 是否有 ZMODEM 会话进行中（terminalRegistry 据此抑制键盘输入）。 */
  isActive: () => boolean;
  /** 主动中止当前会话与在途文件（Ctrl-C / 取消按钮）。 */
  abort: (interruptRemote?: boolean) => void;
  /** 暂存由终端拖拽传入的本地文件路径，供下一次 rz 会话消费。 */
  queueUploadFiles: (paths: string[]) => void;
  /** 终端销毁/会话关闭时调用：中止并清理。 */
  dispose: () => void;
}

export interface ZmodemControllerOptions {
  sessionId: string;
  write: (sessionId: string, dataB64: string) => Promise<void>;
  toTerminal: (bytes: Uint8Array) => void;
}

function toUint8(octets: Uint8Array | number[]): Uint8Array {
  return octets instanceof Uint8Array ? octets : new Uint8Array(octets);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function createZmodemController(opts: ZmodemControllerOptions): ZmodemController {
  const { sessionId, write, toTerminal } = opts;

  let active = false;
  let currentSession: ZmodemSession | null = null;
  // 当前在途文件的后端清理回调（下载→AbortDownload 删残file / 上传→AbortUpload 关句柄）。
  let currentAbort: (() => void) | null = null;
  let queuedUploadPaths: string[] = [];
  let queuedUploadExpiresAt = 0;

  // 下载分块按序写入本地文件。出站 PTY 字节流的保序由注入的 write
  // (transport 层 orderedBySession)负责，这里只管下载这条独立的本地写流。
  const appendQueue = createOrderedQueue();

  // 出站到远端的全部字节(协议帧、文件子包、中止序列、Ctrl-C)都经此合并，同一轮同步产出的
  // 子包合成一次 write；保序由注入的 write 负责。
  const outbound = createByteBatcher((bytes) => write(sessionId, bytesToBase64(bytes)), {
    maxBytes: OUTBOUND_FLUSH_BYTES,
    delay: "microtask",
    onError: (e) => console.error("zmodem write error", e),
  });

  const sentry: ZmodemSentry = new Zmodem.Sentry({
    to_terminal: (octets) => toTerminal(toUint8(octets)),
    sender: (octets) => outbound.push(octets),
    on_retract: () => {
      // 握手被收回（探测到的 ZMODEM 其实不是）：无在途状态可清，留待下次。
    },
    on_detect: (detection) => handleDetect(detection),
  });

  function consume(bytes: Uint8Array) {
    try {
      sentry.consume(bytes);
    } catch (e) {
      // ZMODEM 解析异常：兜底把原始字节写回终端，避免终端因协议错误而卡死。
      console.error("zmodem sentry consume error", e);
      toTerminal(bytes);
    }
  }

  function resolveTarget(): SFTPTransferTarget {
    const { tabData } = useTerminalStore.getState();
    const tabId = Object.keys(tabData).find((id) => Boolean(tabData[id]?.panes[sessionId])) ?? sessionId;
    return { tabId, sessionId };
  }

  function cleanup() {
    active = false;
    currentSession = null;
    currentAbort = null;
  }

  function interruptRemoteCommand() {
    // 走同一个合并器，排在 session.abort() 刚产出的中止序列之后。
    outbound.push(new Uint8Array([3]));
    void outbound.flush();
  }

  function abort(interruptRemote = true) {
    // 先捕获再清空，避免 session.abort() 同步触发 session_end→cleanup 把 currentAbort 抢先置空，
    // 导致后端残file 清理被跳过。
    const backendAbort = currentAbort;
    const session = currentSession;
    currentAbort = null;
    if (session) {
      try {
        session.abort();
      } catch (e) {
        console.error("zmodem session abort error", e);
      }
    }
    if (backendAbort) backendAbort();
    if (interruptRemote && session) interruptRemoteCommand();
  }

  function queueUploadFiles(paths: string[]) {
    queuedUploadPaths = paths;
    queuedUploadExpiresAt = paths.length > 0 ? Date.now() + QUEUED_UPLOAD_TTL_MS : 0;
  }

  function handleDetect(detection: ZmodemDetection) {
    let session: ZmodemSession;
    try {
      session = detection.confirm();
    } catch (e) {
      console.error("zmodem confirm failed", e);
      return;
    }
    active = true;
    currentSession = session;

    // 传输开始即打开文件管理面板，复用其中的 TransferSection 显示进度。
    const target = resolveTarget();
    useSFTPStore.getState().openFileManager(target.tabId);

    session.on("session_end", () => cleanup());

    if (session.type === "receive") {
      startReceive(session, target);
    } else {
      void startSend(session, target);
    }
  }

  // --- 下载：远端 sz ---

  function startReceive(session: ZmodemSession, target: SFTPTransferTarget) {
    session.on("offer", (offer) => {
      void handleOffer(offer, target);
    });
    session.start();
  }

  async function handleOffer(offer: ZmodemOffer, target: SFTPTransferTarget) {
    const details = offer.get_details();
    const name = details.name;
    const size = Number(details.size ?? 0);

    let transferId = "";
    try {
      // 弹原生 Save 对话框并创建文件；用户取消时返回空串。
      transferId = await ZmodemBeginDownload(sessionId, name, size);
    } catch (e) {
      console.error("zmodem begin download failed", e);
    }
    if (!transferId) {
      await offer.skip();
      return;
    }

    // 连续子包攒够(或攒满一个间隔)再整段追加，按序经 appendQueue 落盘。
    const received = createByteBatcher(
      (bytes) => appendQueue.push(() => ZmodemAppendChunk(transferId, bytesToBase64(bytes))),
      {
        maxBytes: DOWNLOAD_FLUSH_BYTES,
        delay: DOWNLOAD_FLUSH_DELAY_MS,
        onError: (e) => console.error("zmodem append error", e),
      }
    );

    useSFTPStore.getState().subscribeExternalTransfer(transferId, target, "download", () => abort());
    currentAbort = () => {
      // 未落盘的字节直接丢弃：后端会删掉半截文件。
      received.discard();
      ZmodemAbortDownload(transferId).catch(console.error);
    };

    offer.on("input", (payload) => received.push(payload));

    try {
      await offer.accept();
      // accept() resolve 时尾部字节可能仍在缓冲、分块多半仍在队列在途；先下发再排空后收尾，
      // 避免文件被提前关闭而截断。
      void received.flush();
      await appendQueue.drain();
      await ZmodemFinishDownload(transferId);
      notifySuccess(i18n.t("zmodem.downloadComplete", { name }));
    } catch (e) {
      console.error("zmodem receive offer failed", e);
      received.discard();
      await ZmodemAbortDownload(transferId).catch(console.error);
    } finally {
      currentAbort = null;
    }
  }

  // --- 上传：远端 rz ---

  async function startSend(session: ZmodemSession, target: SFTPTransferTarget) {
    let files: Array<{ transferId: string; name: string; size: number; mtime: number }> = [];
    const queuedPaths = queuedUploadExpiresAt > Date.now() ? queuedUploadPaths : [];
    queuedUploadPaths = [];
    queuedUploadExpiresAt = 0;
    try {
      if (queuedPaths.length > 0) {
        files = await ZmodemOpenUploadFiles(sessionId, queuedPaths);
      } else {
        // 弹原生多选对话框并逐个打开句柄；用户取消返回空列表。
        files = await ZmodemPickUploadFiles(sessionId);
      }
    } catch (e) {
      console.error("zmodem open upload files failed", e);
    }
    if (!files || files.length === 0) {
      try {
        await session.close();
      } catch (e) {
        console.error("zmodem session close error", e);
      }
      return;
    }

    for (const f of files) {
      await sendOne(session, f, target);
    }

    try {
      await session.close();
    } catch (e) {
      console.error("zmodem session close error", e);
    }
  }

  async function sendOne(
    session: ZmodemSession,
    f: { transferId: string; name: string; size: number; mtime: number },
    target: SFTPTransferTarget
  ) {
    const transferId = f.transferId;
    let xfer;
    try {
      xfer = await session.send_offer({
        name: f.name,
        size: Number(f.size ?? 0),
        mtime: f.mtime ? Number(f.mtime) : undefined,
      });
    } catch (e) {
      console.error("zmodem send_offer failed", e);
      await ZmodemAbortUpload(transferId).catch(console.error);
      return;
    }
    if (!xfer) {
      // 对端跳过该文件：关闭句柄，不计入传输列表。
      await ZmodemAbortUpload(transferId).catch(console.error);
      return;
    }

    useSFTPStore.getState().subscribeExternalTransfer(transferId, target, "upload", () => abort());
    currentAbort = () => {
      ZmodemAbortUpload(transferId).catch(console.error);
    };

    try {
      let eof = false;
      while (!eof) {
        const chunk = await ZmodemReadChunk(transferId, UPLOAD_CHUNK);
        const bytes = base64ToBytes(chunk.data);
        if (bytes.length > 0) {
          // send 同步产出本块的全部子包；立即整批写出并等其完成再读下一块(背压)。
          xfer.send(bytes);
          await outbound.flush();
        }
        eof = chunk.eof;
      }
      await xfer.end();
      await ZmodemFinishUpload(transferId);
      notifySuccess(i18n.t("zmodem.uploadComplete", { name: f.name }));
    } catch (e) {
      console.error("zmodem send file failed", e);
      await ZmodemAbortUpload(transferId).catch(console.error);
    } finally {
      currentAbort = null;
    }
  }

  return {
    consume,
    isActive: () => active,
    abort,
    queueUploadFiles,
    dispose: () => {
      abort(false);
      cleanup();
    },
  };
}
