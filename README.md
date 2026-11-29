这里是荆雪的 Cyrene-Agent 的 Hyprland 分支咪
上游为：https://github.com/Playa-Cyrene/Cyrene-Agent

# Cyrene-Agent · Hyprland 分支

`cyreneOnHyprland` 使用 Electron 离屏渲染与 Rust Wayland 宿主。桌宠、截图、快捷键、提醒中心、自启动、普通窗口和持续置顶已有 Hyprland 验证；热插拔、正式发布后的下载升级与硬件兼容性仍有缺口。

2026-11-29 已同步上游 `master` 的 `56be76ad` 改动。Linux 分叉版本跟随上游核心版本并使用合法的 SemVer 后缀 `-l`，当前包版本为 `1.3.7-l`，界面显示为 `1.3.7l`。不要直接把 `1.3.7l` 写入 `package.json` 或 tag，Electron Builder 与自动更新器会拒绝该非 SemVer 版本。

安装、运行、86 项清单、验收证据、已修复问题和后续方案统一见 **[Linux / Hyprland 文档](docs/linux.md)**。验证范围限于 Hyprland；其他桌面/X11 不验。

测试期间确认 26 次 Quickshell SIGSEGV，集中在输出销毁相关窗口生命周期；隔离复现确认 Caelestia/QS 无需 Cyrene 就能触发同栈崩溃；底层损坏指针来源仍待外部修复。项目自己的 configure/重显生命周期问题已修复，主机光标与普通窗口回归通过。完整业务交互和真实热插拔仍需补验，不能仅凭单测或包摘要通过判定稳定。

## 构建与运行

### 源码运行

准备 Node.js 24、pnpm 10.33.0、Rust 和文档所列系统依赖后：

```bash
pnpm install --frozen-lockfile
pnpm run build:overlay-host
pnpm run build
pnpm start
```

### AppImage

构建 Linux x64 的 AppImage 和 `tar.gz`：

```bash
pnpm run package:linux
```

产物写入 `release/`。AppImage 可直接运行：

```bash
chmod +x release/Cyrene-*.AppImage
./release/Cyrene-*.AppImage
```

默认使用 bitmap renderer；实验性的 DMA-BUF 路径需要显式启用：

```bash
CYRENE_PET_DMABUF=1 ./release/Cyrene-*.AppImage
```

## 剩余项目待办

当前 Linux 分支定位为 **Hyprland x64 预览版**。默认 bitmap 路径已在 Arch Linux / Hyprland / AMD/Mesa 主机通过桌宠、普通窗口、输入、截图、剪贴板和隐藏/重显回归，适合在相同环境日常体验；跨桌面、X11、NVIDIA/Vulkan、arm64 和旧发行版不在已验证范围。DMA-BUF 仍是默认关闭的实验路径。

- [ ] **P0 OVL-07**：真实显示器热插拔、输出销毁和位置恢复。
- [ ] **P0 FOCUS-01**：等待 Quickshell 发送 `xdg-activation` token 后验证通知与托盘焦点。
- [ ] **P0 UPD-02**：使用 `v1.3.7-l` 完成 tag、GitHub Release、下载、增量与跨版本升级验证。
- [ ] **P1 OVL-10**：逐项验证全屏游戏、锁屏、通知中心和面板遮挡。
- [ ] **P1 OVL-24**：补 arm64 交叉构建、打包与目标机运行。
- [ ] **P1 OVL-26**：在旧 glibc 发行版重构建，并核对 AppImage 与宿主动态依赖。
- [ ] **P1 UPD-05**：验证正式版本之间同时更换 Electron、宿主和数据结构时的迁移与回滚。
- [ ] **P2 OVL-14**：完成 DMA-BUF 60 秒持续动画、fd/RSS 长时采样、透明点击和输出切换压力测试。
- [ ] **P2 OVL-20**：补真实触屏、触控笔、拖动手势和 tablet-v2 验证。

## 项目与许可

通用功能说明见 [English README](README.en.md)，其中保留上游项目介绍。源代码遵循 [MIT License](LICENSE)；角色 IP、Live2D 模型与美术资产遵循 [MODEL_LICENSE.md](MODEL_LICENSE.md)及米哈游同人创作规范。

本项目为非官方粉丝同人作品，与 HoYoverse / 米哈游无关联、背书或赞助关系。
