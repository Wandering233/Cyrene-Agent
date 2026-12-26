# OVL-14：Linux 桌宠的 DMA-BUF 传输

[桌宠图层](../linux.md#wayland-实现与契约)默认使用位图。实验模式让 Rust 宿主直接将 Electron 离屏纹理交给 Wayland 合成器，省去主进程中的整帧位图拷贝和套接字像素传输。宿主仍需读取透明度来计算输入区域，实际收益取决于画面变化、同步等待和驱动。

通过 `CYRENE_PET_DMABUF=1 pnpm start` 启用实验模式。它只用于 `layer` 后端，依赖原生模块 `cyrene-fd-bridge.node`。

## 验证环境

2026 年 11 月 29 日在 Arch Linux x64 上验证了纹理导入、可见像素、释放确认、隐藏重显和位图回退。该环境使用 OpenGL/ANGLE，未启用 Vulkan。

| 组件 | 版本或条件 |
|---|---|
| Electron | 44.7.2，Chromium 152.0.7977.149 |
| 合成器 | Hyprland 0.57.2，`zwp_linux_dmabuf_v1` v5，`wp_linux_drm_syncobj_manager_v1` v1 |
| GPU | AMD HawkPoint1，Mesa 26.3.1；`vulkan=disabled_off` |
| 输出 | 2238×1492@120Hz，scale=1 |
| Electron OSR | `offscreen: { useSharedTexture: true, sharedTexturePixelFormat: "argb" }` |

## 纹理格式与导入

Electron 在 `webContents` 的 `paint` 事件中通过 `event.texture.textureInfo` 提供尺寸、格式和底层平面信息。160 × 120 测试帧的首帧数据如下：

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

在小端系统上，Chromium 的 `argb` 对应 BGRA 字节序和 Wayland 的 `DRM_FORMAT_ARGB8888`。首像素为透明的 `0,0,0,0`，中心像素为红色的 `0,0,255,255`。共 19,200 个像素，其中 9,304 个非零。

Hyprland 通告了 `DRM_FORMAT_ARGB8888` 和线性布局。将上述平面参数交给 `zwp_linux_buffer_params_v1` 后，合成器返回 `created`。`supportsZeroCopyWebGpuImport` 描述的是 WebGPU 导入能力，不能用来判断 Wayland 是否接受该缓冲区。

## 协议与生命周期

### 文件描述符传递

文件描述符编号只在所属进程内有效。普通的 `net.Socket.write()` 只能写入字节，无法把 Electron 的文件描述符交给 Rust。[N-API 桥接模块](../../native/cyrene-overlay-host/fd-bridge/fd_bridge.cc) 创建 `AF_UNIX + SOCK_SEQPACKET` 套接字对，启动宿主时将子端映射为文件描述符 3。主进程通过 `sendmsg` 的 `SCM_RIGHTS` 附加数据传递平面描述符。

协议 v2 中，控制消息和帧共用同一条有序通道，保证 `show`、`size` 等消息先于其后的帧到达。宿主事件仍通过原有 Unix 字节流返回。[帧头](../../src/main/pet-overlay/protocol.ts) 的格式如下：

```ts
interface DmabufFrameHeader {
  type: "frame_dmabuf";
  seq: number;
  width: number;
  height: number;
  pixelFormat: "argb8888";
  modifier: string;
  planes: [{ offset: number; stride: number; size: number }];
  timestampUs: number;
  captureUpdateRect?: Rectangle;
  dirtyRect: Rectangle;
}
```

[接收端](../../native/cyrene-overlay-host/src/dmabuf_channel.rs) 使用 `MSG_CMSG_CLOEXEC`。每条控制消息都不带描述符，每帧恰好带一个描述符。消息截断、描述符数量错误、初始化前发帧或序号倒退都会导致通道报错。两条通道使用相同的 `ControlState` 校验尺寸和缩放，帧大小上限为 128 MiB。

### 生产者同步与透明区域

宿主读取平面前调用 `DMA_BUF_IOCTL_EXPORT_SYNC_FILE(READ)`，通过 `poll` 等待 GPU 写入完成。测试帧的 `poll` 返回 `POLLIN`，只说明采样时写入已完成。导出失败或等待超过 2 秒时，宿主拒绝该帧。

[图层宿主](../../native/cyrene-overlay-host/src/main.rs) 以只读方式映射平面，校验偏移、步长和大小，再用 [alpha_rects](../../native/cyrene-overlay-host/src/alpha.rs) 计算透明区域。宿主目前扫描整个平面。按 `captureUpdateRect` 增量更新网格或由渲染进程传递透明区域信息，都需要比较实际开销和点击精度。

`SharedTextureSyncToken` 属于 Chromium 的图像同步机制，不能充当 DRM 的时间线同步对象。显式 Wayland 同步还需要与每帧对应的 acquire 和 release point。当前实现依赖 DMA-BUF 的隐式同步和上述读栅栏。

### 帧提交与回收

当表面尚未收到 `configure` 时，宿主只暂存最新帧。位图与 DMA-BUF 使用统一的帧序号，避免异步导入完成较晚的旧帧覆盖新帧。切换输出时，宿主清除旧表面的格式反馈，等新表面给出反馈后重新判断兼容性。

连续保留 4 帧时，Electron 提供了不同的文件描述符。释放纹理后，后续帧开始复用描述符。只提交第一帧时，等待 3 秒仍未收到 `wl_buffer.release`。提交第二帧后，合成器才释放第一帧：

```text
ATTACH 0
ATTACH 1
RELEASE 0
RESULT released0=1 released1=0
```

读栅栏表示 GPU 已完成写入，`wl_buffer.release` 表示合成器已结束读取。如果发送描述符后立刻归还纹理，Chromium 可能覆盖合成器仍在读取的内容。反过来，如果每帧都等到释放后才提交下一帧，第一帧就可能阻塞整个队列。

[主进程](../../src/main/pet-overlay/controller.ts) 按 `seq` 保存最多 4 个在途纹理，满额时丢弃并释放新帧。对于已提交的缓冲区，宿主收到 `wl_buffer.release` 后返回 `frame_ack`，主进程才调用对应的 `texture.release()`。宿主退出时，清理该宿主实例仍占用的纹理。静态页面重显时可通过 `webContents.invalidate()` 请求新帧。

### 回退到位图

实验模式保留独立的位图渲染窗口。格式不兼容、映射或导入失败、能力反馈超时会触发回退。隐藏、尺寸变化和过期帧等临时状态可以重试。

普通通道恢复传输前，[宿主客户端](../../src/main/pet-overlay/host-client.ts) 会同步初始化参数、图层、光标、交互状态和可见性。连续 8 次发送遇到背压，或 4 个在途槽位全部占用且最早一帧等待达到 3 秒时，主进程停掉旧宿主，改用位图模式启动新的宿主。单个静态帧长期未释放不会触发此超时。

## 回归测试

完成[源码构建](../linux.md#从源码运行)后，在 Hyprland 会话中运行：

```bash
pnpm run verify:fd-bridge
pnpm run verify:linux-dmabuf-overlay
```

[桥接测试](../../scripts/verify/fd-bridge.mjs) 检查控制消息和帧的传递顺序。[桌宠测试](../../scripts/verify/linux-dmabuf-overlay.mjs) 检查 2 倍尺寸、可见像素、合成器导入、释放确认和清理。重显耗时以再次出现可见像素为准，测试要求低于 3 秒，验证环境中测得约 0.3 至 0.4 秒。[回退测试](../../scripts/verify/linux-dmabuf-fallback.mjs) 覆盖初始化前发帧、拒绝不支持的布局以及恢复位图通道。

### 尚未覆盖的场景

| 场景 | 验证方法 |
|---|---|
| 持续动画 | 在同一模型、输出和缩放下分别运行位图与 DMA-BUF 模式至少 60 秒，检查黑帧、撕裂、乱序和 GPU 进程重启。 |
| 帧池与资源 | 延迟释放缓冲区，观察 `wl_buffer`、文件描述符数量和常驻内存。隐藏或退出后核对各进程占用。 |
| 性能 | 分别记录纹理交付、栅栏等待、导入和释放耗时，以及主进程、宿主和 GPU 进程的 CPU 占用。 |
| 输入和缩放 | 对比 1、1.25、1.5 和 2 倍下的透明穿透、点击、拖拽、双击、滚轮和触控。 |
| 切换输出 | 检查旧缓冲区释放、新表面格式反馈和首帧顺序，确认首帧在 `configure` 之后提交。 |
| 驱动兼容性 | Intel、NVIDIA、Vulkan 和 arm64 需单独检查纹理缺失、空帧及进程异常后的恢复。 |

### 相关驱动问题

- [Electron #52618](https://github.com/electron/electron/issues/52618)：NVIDIA 私有驱动上 `event.texture` 可能为 `null`，`paint` 仍正常触发。
- [Electron #53271](https://github.com/electron/electron/issues/53271)：部分 Linux/NVIDIA/Vulkan 场景返回格式正确的 DMA-BUF，但内容全零。
- [Electron #54553](https://github.com/electron/electron/issues/54553)：使用 Electron `sharedTexture.importSharedTexture` 的 AMD/Vulkan 场景可触发 GPU process `CHECK` 崩溃。

Cyrene 将离屏纹理交给 Rust 宿主，没有调用 Electron 的 `sharedTexture.importSharedTexture`。上面的报告涉及不同的驱动和接口，不能据此判定本项目的实机结果。

## 参考资料

- [Electron 44.7.2 OSR shared texture 实现](https://github.com/electron/electron/blob/v44.7.2/shell/browser/osr/osr_video_consumer.cc)
- [Electron OSR 原生处理说明](https://github.com/electron/electron/blob/v44.7.2/shell/browser/osr/README.md)
- [Wayland linux-dmabuf-v1](https://gitlab.freedesktop.org/wayland/wayland-protocols/-/blob/main/stable/linux-dmabuf/linux-dmabuf-v1.xml)
- [Wayland linux-drm-syncobj-v1](https://gitlab.freedesktop.org/wayland/wayland-protocols/-/blob/main/staging/linux-drm-syncobj/linux-drm-syncobj-v1.xml)
- [Linux DMA-BUF userspace API](https://docs.kernel.org/driver-api/dma-buf.html)
- [Smithay client toolkit `DmabufState`](https://github.com/Smithay/client-toolkit/blob/master/src/dmabuf.rs)
