# OVL-14：Linux shared texture / DMA-BUF 可行性研究

更新于 **2026-11-29**。本文记录 OVL-14 的研究结论，以及随后落地的 feature-gated 原型和验收证据。

> **实施状态（2026-11-29）**：协议 v2、`SOCK_SEQPACKET + SCM_RIGHTS` 通道、`zwp_linux_dmabuf_v1` 导入、`wl_buffer.release` 驱动的 texture ack、hide/show 重显和 bitmap fallback 已接入。当前环境真实 Electron E2E 已通过可见像素、compositor import、release ack 与约 0.3–0.4 秒重显；原型仍只对 Hyprland + AMD/Mesa + linear modifier 宣告可用，生产默认保持关闭。

## 结论

当前链路已经形成可运行原型，但仍不能直接把 `offscreen.useSharedTexture` 切为生产默认值。

- Electron 44.7.2 在当前 **Arch Linux / Hyprland 0.57.2 / AMD HawkPoint / Mesa 26.3.1 / x64** 环境能交付真实 DMA-BUF：首帧为单 plane、BGRA、`DRM_FORMAT_MOD_LINEAR`，CPU 映射可读到透明角和红色内容，Hyprland 对同一组 fd、stride、offset、modifier 返回 `created`。
- Electron `paint` 事件没有公开 acquire fence，`SharedTextureSyncToken` 也不能交给独立 Rust 宿主。原型改为对 plane fd 调用 `DMA_BUF_IOCTL_EXPORT_SYNC_FILE(READ)`，用返回的 sync_file 和 `poll` 等待生产写入；ioctl 不受支持或 2 秒超时会安全回退 bitmap。
- `texture.release()` 是归还 Chromium 帧池，不等于“已经发送”。直接 attach DMA-BUF 时必须等宿主收到该 `wl_buffer` 的 `release` 事件后再通知主进程释放；同时不能串行等待当前帧 release，因为 Wayland 通常在下一帧替换或 surface 隐藏时才释放上一帧，需要 2～4 个有界 in-flight buffer。
- Electron API 仍是实验性接口。NVIDIA 私有驱动上可能出现 `texture: null`，部分 Linux/ANGLE Vulkan 组合存在零内容或 GPU process `CHECK` 崩溃；生产实现必须有逐帧 CPU fallback。
- DMA-BUF 省掉了主进程 bitmap 拷贝和 socket 像素流量，但现有透明命中区域依赖逐像素 alpha。直接路径要么继续读取 dirty rect 来更新输入区域，要么由 renderer 另发 alpha 形状；这一点必须先验收，不能以整块矩形替代现有穿透契约。
- 已落地 Linux、AMD/Mesa、feature-gated 的端到端原型：控制与 DMA-BUF 帧共用有序 `SOCK_SEQPACKET` 通道，再接 `zwp_linux_dmabuf_v1` 和 `wl_buffer.release` ack。宿主在 configure 前暂存最新帧，并用跨 bitmap/DMA-BUF 的 seq 高水位拒绝旧 import；两条输入路径共用控制边界校验。终止性失败切回 bitmap 前会在普通帧流重放当前 init/层/光标/交互/可见性快照。输出切换会立即丢弃旧 surface feedback 并等待新 proxy 反馈。当前状态为部分完成，生产默认仍关闭，压力与其他驱动矩阵通过后再扩大范围。

## 核对范围

本次核对使用仓库当前版本：

| 组件 | 版本或条件 |
|---|---|
| Electron | 44.7.2，Chromium 152.0.7977.149 |
| 合成器 | Hyprland 0.57.2，`zwp_linux_dmabuf_v1` v5，`wp_linux_drm_syncobj_manager_v1` v1 |
| GPU | AMD HawkPoint1，Mesa 26.3.1；`vulkan=disabled_off` |
| 输出 | 2238×1492@120Hz，scale=1 |
| Electron OSR | `offscreen: { useSharedTexture: true, sharedTexturePixelFormat: "argb" }` |

不使用 `--enable-features=Vulkan`。当前 OpenGL/ANGLE 路径已经能交付纹理，而 Electron `sharedTexture` 导入路径在 Linux Vulkan 上另有已知 GPU process 崩溃。

## Electron Linux handle 的实际形状

`webContents.on("paint", (event, dirtyRect, image) => ...)` 在 shared texture 模式通过 `event.texture` 提供：

```ts
type TextureInfo = {
  widgetType: "popup" | "frame";
  pixelFormat: "rgba" | "bgra" | "rgbaf16";
  codedSize: Size;
  visibleRect: Rectangle;
  contentRect: Rectangle;
  colorSpace: ColorSpace;
  timestamp: number; // μs
  metadata: {
    captureUpdateRect?: Rectangle | null;
    sourceSize?: Size | null;
    regionCaptureRect?: Rectangle | null;
    frameCount?: number;
  };
  handle: {
    nativePixmap?: {
      planes: Array<{ fd: number; offset: number; stride: number; size: number }>;
      modifier: string;
      supportsZeroCopyWebGpuImport: boolean;
    };
  };
};
```

本次 160×120 探针首帧的实际值：

```text
pixelFormat=bgra
codedSize=160x120
stride=768
offset=0
plane.size=92160
planes=1
modifier=0
supportsZeroCopyWebGpuImport=false
```

`argb` 是 Chromium `VideoPixelFormat` 的命名。小端 Linux 上其内存字节序为 BGRA，对应 Wayland 的 `DRM_FORMAT_ARGB8888`。该格式带 alpha，适合透明桌宠。NV12 没有透明 alpha，不应作为桌宠候选。

当前交付字节中同时具有：

- 透明角：首像素 BGRA 为 `0,0,0,0`；
- 非透明内容：中心像素 BGRA 为 `0,0,255,255`；
- 160×120 帧中 9,304 个非零像素；
- 19,200 个像素中不是全零，排除了“handle 结构正确但内容未写入”的情况。

`supportsZeroCopyWebGpuImport` 只描述 Chromium/WebGPU 内部能否零拷贝导入，**不能**作为 Wayland DMA-BUF 格式兼容性的判断条件。本次该值为 `false`，Hyprland 仍成功导入同一 buffer。

## 本地验证

以下最初数值来自 2026-11-29 的临时 Electron/Wayland 探针。同等检查现已固化到 `scripts/verify/fd-bridge.mjs` 与 `scripts/verify/linux-dmabuf-overlay.mjs`，覆盖无 fd 控制消息与带 fd 帧的有序传输、真实可见像素、`zwp_linux_buffer_params_v1.created`、`wl_buffer.release` ack、重显和清理。

### Wayland 格式与导入

直接绑定 `zwp_linux_dmabuf_v1` v3 读取格式表，当前 Hyprland 同时通告：

```text
DRM_FORMAT_ARGB8888
DRM_FORMAT_ARGB8888 + DRM_FORMAT_MOD_LINEAR
```

用 Electron 首帧的 fd、`offset=0`、`stride=768`、`modifier=0`、160×120 和 `DRM_FORMAT_ARGB8888` 创建 `zwp_linux_buffer_params_v1`，收到：

```text
DMABUF_IMPORT_CREATED
```

这证明当前组合不是只有“可读 CPU dmabuf”，而是合成器确实接受了该 GPU buffer。正式实现仍应使用 v4+ 的 surface feedback 校验 format/modifier/device，而不是只依赖启动时全局格式表。

### 释放与帧池复用

连续保留 4 帧不释放时，Electron 依次给出不同的 dmabuf fd；释放后再有新 paint，首帧的 fd 被复用。这与 Chromium `GpuMemoryBufferVideoFramePool` 的有限帧池一致。

因此不能在发送 fd 后立刻调用 `texture.release()`：宿主虽然持有 SCM_RIGHTS 副本，但 Chromium 会马上把同一 GPU 后备存储重用于下一帧；合成器若还没采样，旧帧会被覆盖。也不能假设“fd 数字相同”或“每次都是新分配”；必须按 `seq` 保存原始 `texture` 对象。

### attach 与 release 时序

用 Electron 前两帧的 fd 分别创建两个 `wl_buffer` 后实测：

```text
ATTACH 0
ATTACH 1
RELEASE 0
RESULT released0=1 released1=0
```

只 attach 第一帧并等待 3 秒时，`wl_buffer.release` 不会到达；替换成第二帧后，第一帧才 release，而当前可见的第二帧仍保持占用。这是 Wayland 正常的缓冲寿命，不是泄漏。

因此 DMA-BUF 路径不能沿用“发送一帧并等待 ack 后才发送下一帧”的串行模型，否则会在首帧 display 后停止产帧。原型应采用有界流水线：

- 允许至少 2 个、初期建议最多 4 个 in-flight Chromium texture；
- 每个新 paint 可替换当前 `wl_buffer`，同时异步等待被替换 buffer 的 release；
- 最新可见 buffer 可能长期不 release，直到隐藏、输出切换或连接结束；
- 达到上限时应丢弃并立即释放新 texture，而不是覆盖仍被合成器引用的旧 buffer；
- host crash/重启时关闭 Wayland connection，并在主进程释放所有旧 `seq`；不能等已死宿主补发 ack。

### fence 观测

对本次首帧 fd 执行 `DMA_BUF_IOCTL_EXPORT_SYNC_FILE`：

```text
EXPORT status=0 fd=<valid>
POLL status=1 revents=POLLIN
```

说明该帧在 `paint` 回调时已能导出 read fence，且该次采样时 fence 已完成。这是单个采样的正向证据，**不是**对“paint 总在 GPU 写完后才触发”的证明。正式原型需要在 GPU 高负载、不同分辨率和持续动画下统计：

- ioctl 是否可用；
- 导出时 fence 是否尚未完成；
- 最长等待时间；
- 是否出现撕裂、旧帧、黑帧或 Chromium GPU process 重启。

Wayland `linux-dmabuf-v1` 在未使用扩展时规定使用 DMA-BUF reservation 上的隐式同步。Hyprland 也支持 `wp_linux_drm_syncobj_v1`，但该协议要求 acquire/release timeline point，Electron OSR 并不直接提供对应对象。不能把 Electron 的 opaque `SharedTextureSyncToken` 当成 DRM syncobj fd 使用。

## 为什么不能沿用现有字节流

当前宿主协议是 Unix `SOCK_STREAM`：

```text
JSON header\n
stride * height bytes
```

Unix stream 上的普通 `write()` 不能携带任意文件描述符。Node `net.Socket` 也没有公开 `SCM_RIGHTS` 发送接口。两条看似省事的路径都不应使用：

1. 把 fd 数字写入 JSON：fd 编号只在 Electron 进程内有效，宿主进程中的同号 fd 是另一资源。
2. 用 `/proc/<pid>/fd/<n>` 让宿主重新打开：存在 fd 复用竞态，并受 `hidepid`、容器和权限策略影响，不满足失败可解释的边界。

需要加入一个小型原生桥接层，通过 Unix socket 的 `SCM_RIGHTS` 传递 fd。建议使用 `AF_UNIX + SOCK_SEQPACKET`，一帧一条消息，消息正文放 header，ancillary data 放 1 个 plane fd。这样 fd 与帧元数据天然一一对应，不需要从 stream chunk 中猜 ancillary 归属。

可选实现：

- **已采用最小 N-API 模块**：创建 socketpair，把子端 fd 作为 `spawn` 的额外 stdio 文件（fd 3）交给宿主，父端用非阻塞 `sendFd(header[, fd])` 发送控制或帧。模块只使用 N-API 和 POSIX socket，不链接 Chromium。
- FFI 依赖方案：也能调用 `socketpair/sendmsg/close`，但会引入额外原生二进制、许可证和打包校验；除非项目已有成熟 FFI 基础设施，否则不优先。
- 独立 fd broker 进程：仍需解决 Node 如何把新 fd 动态交给 broker，没有减少复杂度。

当前 `spawn` 已经为两个宿主建立独立 Unix socket；新增 fd 通道不会扩大权限。fd 消息接收端必须使用 `MSG_CMSG_CLOEXEC`，限制 plane 数为 1（BGRA 路径）或最多 4，拒绝 `MSG_CTRUNC` 和多余 fd，并在全部错误分支关闭收到的 fd。

## 协议与生命周期

协议已升级到 v2。宿主事件继续走原有 Unix socket；像素帧分两种互斥模式：

- `frame`：legacy shm bitmap，保留 CPU fallback；
- `frame_dmabuf`：fd 通道发送，正文至少包含：

```ts
interface DmabufFrame {
  type: "frame_dmabuf";
  seq: number;
  width: number;
  height: number;
  pixelFormat: "argb8888";
  modifier: string;
  planes: Array<{ offset: number; stride: number; size: number }>;
  timestampUs: number;
  captureUpdateRect?: Rectangle;
  dirtyRect: Rectangle;
}
```

一条帧消息对应一个 plane。v2 握手完成后，表面控制与帧都通过同一条有序通道发送；控制消息不带 fd，帧消息恰好带一个 fd。旧宿主仍由现有版本检查拒绝，不能静默降级到未知语义。

推荐状态机：

1. `paint` 收到 `event.texture`，校验尺寸、格式、plane 和 fd 数；若 in-flight 已达上限，直接丢弃并 release 新帧。
2. 主进程把 `texture` 保存在 `seq -> texture`，通过 fd 通道发送 header 和 fd。
3. 宿主按 `zwp_linux_dmabuf_v1` feedback 检查 `ARGB8888 + modifier`，创建 `wl_buffer`。
4. 等 layer surface 已 configure 且可见后 attach、damage、commit；不要等待上一帧 ack 后才允许下一次 commit。configure 前只保留最新帧，全局 seq 高水位阻止较旧的异步 import 覆盖新帧。控制消息在 fd reader 内先经过与 bitmap 流相同的 `ControlState` 校验。
5. 当后续 buffer 替换旧 buffer，或隐藏/输出切换释放旧 buffer 时，宿主按原 `seq` 异步发送 `frame_ack { seq, mode: "dmabuf", accepted, reason? }`。
6. 主进程按 `seq` 找到 `texture` 并调用一次 `texture.release()`，删除映射。

`wl_buffer.release` 之前不能 ack，不能销毁宿主侧 buffer，也不能让 Electron 回收帧池槽位。最新可见 buffer 的 release 可能一直不出现，因此不能把它当作超时错误；应保留这一槽位，直到被替换、surface 销毁或宿主连接关闭。当前 CPU 路径“commit 后立即 ack”的语义不能直接复用于 DMA-BUF。

需要同时处理静态页面：没有新 paint 时不会产生新 texture。隐藏后重显若旧 buffer 已 release，主进程应调用 `webContents.invalidate()` 强制新一帧，不能依赖旧的 CPU `latest` 缓存。终止性失败关闭 DMA-BUF 时，先向普通流重放最新 init/layer/cursor/interactive/visibility，再发送 bitmap，保证正常 stream 的 decoder 和宿主表面状态已同步；连续 8 次 `EAGAIN/ENOBUFS`、或 4 个 in-flight 槽位连续 3 秒没有 ack，会触发该回退；成功发送或 accepted ack 会把连续背压计数归零。

## 透明输入区域

这是直接 DMA-BUF 路径最容易漏掉的契约。现有 `alpha_rects()` 读取完整 BGRA bitmap 并生成 `wl_region`；shared texture 模式下 `image` 通常为空，宿主只有 GPU buffer，因此不能直接复用当前逻辑。

可选方案按推荐顺序：

1. **dirty-rect 增量 alpha 扫描（原型首选）**：宿主保留上一帧的粗粒度 alpha mask；每帧只映射 `metadata.captureUpdateRect`，更新对应网格后重建有限数量的 input rect。它保留现有透明穿透能力，CPU 工作量由完整帧降为变化区域，但仍需 DMA-BUF CPU 同步。
2. **renderer 发布 alpha rect 元数据（生产优先候选）**：渲染进程按低频率生成粗粒度 mask/rect，跟随 frame seq 传给 main。显示仍零拷贝，输入区域不依赖宿主回读 GPU 内容。需要额外 IPC 和高频数据量约束。
3. **整块矩形输入区域**：实现最简单，但会破坏透明区域点击穿透，不能作为桌宠生产默认值。

如果输入区域必须每帧精确，DMA-BUF 的性能收益会被 CPU 映射和扫描部分抵消；应把“透明区域命中”和“可见帧呈现”拆开测量，不能只看 socket 写速。

## 同步策略

分三层落地：

1. **隐式同步原型**：按 Wayland `linux-dmabuf-v1` 默认语义 attach，并用 `wl_buffer.release` 管控回收。先在 AMD/Mesa 上做持续动画压力测试。
2. **已实现 acquire fence**：宿主在 fd 到达后导出 `DMA_BUF_SYNC_READ` sync_file，并在 CPU 映射和 attach 前 `poll`；fence 不可导出或超时会拒绝该帧并回退 bitmap。
3. **显式 Wayland 同步（仅在压力测试证明需要时）**：接入 `wp_linux_drm_syncobj_v1`，为 `wl_surface` 设置 acquire 和 release point。若无法可靠取得与 Electron 输出帧一一对应的 timeline point，则退到 GPU-copy 中间 buffer，而不是关闭校验。

不要直接把 Chromium gpu process 的 sync token 字符串转给 Rust。它只对 Chromium GPU shared-image 系统有意义。也不要假设 `wl_buffer.release` 能替代 producer fence：前者表示合成器用完，后者表示 producer 写完。

## 驱动与兼容性

实验性 shared texture 在 Linux 上没有统一质量门槛：

- [Electron #52618](https://github.com/electron/electron/issues/52618)：NVIDIA 私有驱动上 `event.texture` 可能为 `null`，`paint` 仍正常触发；
- [Electron #53271](https://github.com/electron/electron/issues/53271)：部分 Linux/NVIDIA/Vulkan 场景返回格式正确的 DMA-BUF，但内容全零；
- [Electron #54553](https://github.com/electron/electron/issues/54553)：使用 Electron `sharedTexture.importSharedTexture` 的 AMD/Vulkan 场景可触发 GPU process `CHECK` 崩溃。

本项目不需要 Electron 的 `sharedTexture.importSharedTexture/sendSharedTexture`；直接把 OSR 的 DMA-BUF 给独立 Rust Wayland 宿主，能绕开第 3 条的 Electron 导入路径。但这不代表所有驱动都能交付有效像素。运行时检测和 CPU fallback 仍属于功能的一部分，不是临时补丁。

首批支持范围应与当前文档一致：Arch/Hyprland、AMD/Mesa、x64。Intel、NVIDIA、Mesa Vulkan、ARM64 和旧 glibc 只在验证通过后再扩大声明。

## 验收门槛

原型至少覆盖以下真实边界，单测或“buffer 元数据看起来正确”不能替代：

| 场景 | 通过条件 |
|---|---|
| 首帧/透明度 | dmabuf 内容非零；透明角落为 `(0,0,0,0)`；颜色和 CPU bitmap 基线一致 |
| 持续动画 | 60s 无黑帧、撕裂、顺序错乱；GPU/宿主崩溃计数为零 |
| 帧池压力 | 保留/延迟释放不耗尽 Chromium pool；ack 后 fd 和 texture 映射清零 |
| 隐藏/重显 | `release` 后才回收；活动 renderer 强制产生新帧，不显示旧内容 |
| resize/zoom/scale | 1x、1.25x、1.5x、2x 尺寸和输入坐标一致，configure 前不 attach |
| 输出切换 | 旧输出 buffer 最终 release，新 surface configure 后首帧正确 |
| 透明命中 | 透明区穿透、模型区点击/拖拽/双击/滚轮/触控契约与 CPU 路径一致 |
| 失败回退 | `texture=null`、格式不符、fd 发送失败、导入失败、ack 超时均回到 CPU 路径且无泄漏 |
| 资源 | 60s 采样中 GPU fd、主进程 fd、宿主 wl_buffer、RSS 不持续增长 |
| GPU/驱动矩阵 | 当前 AMD/Mesa 必测；其他组合明确标“未验”，不得由 AMD 结果推导通过 |

性能验收同时记录：

- `paint` 到 main 收到 texture 的延迟；
- fd 发送、合成器 import、buffer release 的分布；
- fenced/unfenced 比例；
- 主进程 CPU/RSS、宿主 CPU、GPU process CPU、fd 数量；
- 与当前 bitmap 路径同一模型、同一缩放、同一输出的 60s A/B。

## 实施拆分

1. 已完成：增加不从 renderer 暴露的原生 fd 通道，验证 `SOCK_SEQPACKET + SCM_RIGHTS` 和显式 close。
2. 已完成：pet overlay 增加 feature flag，开启 shared texture；保留 bitmap 路径，并在 Electron 同时提供 `NativeImage` 时自动回退。
3. 已完成：宿主接入 `DmabufState`/`zwp_linux_buffer_params_v1` 并验证 `wl_buffer.release`。
4. 已完成：接入有序控制/帧通道、全局 seq、resize、hide/show 和输出切换。
5. 待完成：用 dirty-rect alpha mask 保持透明输入区域，再比较 renderer alpha metadata 是否更省。
6. 待完成：通过 AMD/Mesa 压力验收后再决定是否引入 DRM syncobj；在此之前不做“全驱动零拷贝”声明。

新增原生模块、fd 通道和打包文件已补 CI 构建、摘要校验与 `--version`/握手测试。仅新增 Rust host 依赖不够，因为最关键的 `SCM_RIGHTS` 发送端位于 Electron 主进程。

## 参考资料

- [Electron 44.7.2 OSR shared texture 实现](https://github.com/electron/electron/blob/v44.7.2/shell/browser/osr/osr_video_consumer.cc)
- [Electron OSR 原生处理说明](https://github.com/electron/electron/blob/v44.7.2/shell/browser/osr/README.md)
- [Wayland linux-dmabuf-v1](https://gitlab.freedesktop.org/wayland/wayland-protocols/-/blob/main/stable/linux-dmabuf/linux-dmabuf-v1.xml)
- [Wayland linux-drm-syncobj-v1](https://gitlab.freedesktop.org/wayland/wayland-protocols/-/blob/main/staging/linux-drm-syncobj/linux-drm-syncobj-v1.xml)
- [Linux DMA-BUF userspace API](https://docs.kernel.org/driver-api/dma-buf.html)
- [Smithay client toolkit `DmabufState`](https://github.com/Smithay/client-toolkit/blob/master/src/dmabuf.rs)
