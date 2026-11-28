import { app, BrowserWindow, type NativeImage } from "electron";
import path from "node:path";
import { IPC } from "../../shared/ipc-channels";
import { PetOverlayHostClient } from "./host-client";
import { resolvePointerClickCount, type PointerClickState } from "./click-count";
import {
  OVERLAY_HOST_VERSION,
  PROTOCOL_VERSION,
  frameStride,
  pointerButtonName,
  type ControlMessage,
  type DragEvent,
  type HostEvent,
  type PointerEvent,
} from "./protocol";

export interface PetOverlayControllerOptions {
  isDev: boolean;
  binaryPath: string;
  width: number;
  height: number;
  x: number;
  y: number;
  zoom: number;
  alwaysOnTop: boolean;
  showOnReady: boolean;
  /** Integer render scale (physical pixels per logical pixel). */
  scale?: number;
  /** Output name (e.g. HDMI-A-1) selected by Electron; empty/undefined = compositor default. */
  output?: string;
  /** Global logical origin of the selected output; wire positions are output-local. */
  outputOrigin?: { x: number; y: number };
  outputPositions?: Record<string, { x: number; y: number }>;
  followOutputScale?: boolean;
}

export interface PetOverlayOutput {
  name: string;
  origin: { x: number; y: number };
  scale: number;
}

interface LatestFrame {
  bitmap: Buffer;
  width: number;
  height: number;
}

const MAX_HOST_RESTARTS = 3;
const HOST_RESTART_DELAYS_MS = [500, 1500, 3000];

/**
 * Linux/Wayland pet backend.
 *
 * The renderer is a normal, hidden offscreen BrowserWindow running the exact
 * same Live2D page as the Windows pet. Each painted frame is streamed to a
 * small native Wayland process which owns the real layer-shell surface,
 * computes the alpha input region and handles dragging. Electron never needs
 * to position or hit-test a real Wayland window.
 */
export class PetOverlayController {
  readonly window: BrowserWindow;
  private readonly options: PetOverlayControllerOptions;
  private renderScale: number;
  private x: number;
  private y: number;
  private output: string | undefined;
  private outputOrigin: { x: number; y: number };
  private outputs: PetOverlayOutput[] = [];
  private outputPositions: Record<string, { x: number; y: number }>;
  private restoreOutput: string | undefined;
  private dragging = false;
  private width: number;
  private height: number;
  private zoom: number;
  private visible: boolean;
  private alwaysOnTop: boolean;
  private host: PetOverlayHostClient | null = null;
  private hostReady = false;
  private hostGeneration = 0;
  private restartAttempts = 0;
  private restartScheduled = false;
  private restartTimer: NodeJS.Timeout | null = null;
  private stableTimer: NodeJS.Timeout | null = null;
  private failed = false;
  private disposed = false;
  private latest: LatestFrame | null = null;
  private lastPointerClick: PointerClickState | null = null;
  private cursor = "default";
  private pressedButtons = new Set<"left" | "middle" | "right">();
  private frameSeq = 0;
  private framesSent = 0;
  private framesDropped = 0;
  private lastSentSeq = -1;
  private lastSentAt = 0;
  private lastLatencyMs: number | null = null;
  private lastStatsAt = Date.now();
  private readyEmitted = false;
  private pageLoaded = false;

  constructor(options: PetOverlayControllerOptions) {
    this.options = options;
    this.renderScale = Math.max(1, Math.round(options.scale ?? 1));
    this.width = options.width;
    this.height = options.height;
    this.x = options.x;
    this.y = options.y;
    this.output = options.output;
    this.outputOrigin = options.outputOrigin ?? { x: 0, y: 0 };
    this.outputPositions = { ...options.outputPositions };
    this.zoom = options.zoom;
    this.visible = options.showOnReady;
    this.alwaysOnTop = options.alwaysOnTop;

    this.window = new BrowserWindow({
      width: Math.round(this.width * this.renderScale),
      height: Math.round(this.height * this.renderScale),
      show: false,
      frame: false,
      transparent: true,
      skipTaskbar: true,
      resizable: false,
      hasShadow: false,
      focusable: false,
      webPreferences: {
        preload: path.join(app.getAppPath(), "dist", "preload", "preload", "index.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        offscreen: true,
        backgroundThrottling: false,
        additionalArguments: ["--cyrene-pet-overlay=1"],
      },
    });

    this.window.setTitle("Cyrene Pet Overlay");
    this.window.webContents.setFrameRate(this.visible ? 60 : 2);
    this.window.webContents.on("paint", (_event, _dirty, image) => this.handlePaint(image));
    this.window.webContents.on("cursor-changed", (_event, cursor) => {
      if (this.disposed || this.failed) return;
      this.cursor = cursor;
      if (this.hostReady) this.host?.sendControl({ type: "cursor", cursor });
    });
    this.window.webContents.on("console-message", (_event, _level, message) => {
      console.log("[PetOverlayRenderer]", message);
    });

    this.window.on("closed", () => this.dispose());
    this.window.webContents.on("render-process-gone", (_event, details) => {
      this.fail(new Error(`pet overlay renderer gone: ${details.reason}`));
    });
    this.window.webContents.once("did-finish-load", () => {
      this.pageLoaded = true;
      this.window.webContents.send(IPC.PET_VISIBILITY_CHANGED, this.visible);
      this.emitReady();
    });

    if (options.isDev) {
      void this.window.loadURL("http://localhost:5173");
    } else {
      void this.window.loadFile(path.join(app.getAppPath(), "dist", "renderer", "index.html"));
    }

    void this.startHost();
  }

  getFrameStats(): { sent: number; dropped: number; restarts: number } {
    return { sent: this.framesSent, dropped: this.framesDropped, restarts: this.restartAttempts };
  }

  getPosition(): { x: number; y: number } {
    return { x: this.x, y: this.y };
  }

  getOutput(): string | undefined {
    return this.output;
  }

  reconcileOutputs(outputs: PetOverlayOutput[]): void {
    this.outputs = outputs;
    if (this.output && !outputs.some((item) => item.name === this.output)) {
      this.outputPositions[this.output] = { x: this.x - this.outputOrigin.x, y: this.y - this.outputOrigin.y };
      this.restoreOutput ??= this.output;
    }
    const restore = outputs.find((item) => item.name === this.restoreOutput);
    const position = restore && this.outputPositions[restore.name];
    if (restore && position && !this.dragging) {
      this.restoreOutput = undefined;
      this.output = restore.name;
      this.outputOrigin = restore.origin;
      this.x = restore.origin.x + position.x;
      this.y = restore.origin.y + position.y;
      this.setRenderScale(restore.scale);
      if (this.hostReady) this.sendInit();
    }
  }

  private setRenderScale(scale: number): void {
    if (!this.options.followOutputScale) return;
    // Native Wayland offscreen windows do not reliably shrink after setSize.
    // Keep the highest required sampling scale for this renderer's lifetime.
    const next = Math.max(this.renderScale, Math.min(8, Math.ceil(scale)));
    if (!Number.isFinite(next) || next === this.renderScale) return;
    this.renderScale = next;
    this.latest = null;
    this.window.setSize(this.width * next, this.height * next);
    if (this.hostReady) this.sendInit();
  }

  private sendInit(): void {
    this.host?.sendControl({ type: "init", protocol: PROTOCOL_VERSION,
      width: this.width, height: this.height, x: this.x - this.outputOrigin.x, y: this.y - this.outputOrigin.y,
      scale: this.renderScale, output: this.output });
  }

  isVisible(): boolean {
    return this.visible;
  }

  show(): void {
    if (this.failed || this.disposed) return;
    this.visible = true;
    if (!this.window.isDestroyed()) {
      // Hidden windows render at 2 fps; restore the interactive rate and send
      // the latest frame before asking the compositor to show the surface.
      this.window.webContents.setFrameRate(60);
      this.window.webContents.send(IPC.PET_VISIBILITY_CHANGED, true);
    }
    if (this.hostReady) {
      this.host?.sendControl({ type: "show" });
      this.flushLatestFrame();
    }
  }

  hide(): void {
    if (this.failed || this.disposed) return;
    this.visible = false;
    if (!this.window.isDestroyed()) {
      this.window.webContents.setFrameRate(2);
      this.window.webContents.send(IPC.PET_VISIBILITY_CHANGED, false);
    }
    if (this.hostReady) this.host?.sendControl({ type: "hide" });
  }

  moveTo(x: number, y: number): void {
    if (this.failed || this.disposed) return;
    this.x = Math.round(x);
    this.y = Math.round(y);
    this.restoreOutput = undefined;
    if (this.hostReady) this.host?.sendControl({
      type: "move", x: this.x - this.outputOrigin.x, y: this.y - this.outputOrigin.y,
    });
    this.emitMoved();
  }

  moveBy(dx: number, dy: number): void {
    this.moveTo(this.x + dx, this.y + dy);
  }

  setZoom(zoom: number): void {
    if (this.failed || this.disposed) return;
    if (!Number.isFinite(zoom) || zoom <= 0) return;
    this.zoom = zoom;
    const width = Math.round(this.options.width / this.options.zoom * zoom);
    const height = Math.round(this.options.height / this.options.zoom * zoom);
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    this.window.setSize(
      Math.round(width * this.renderScale),
      Math.round(height * this.renderScale),
    );
    this.latest = null;
    if (this.hostReady) {
      this.host?.sendControl({ type: "size", width, height });
    }
    if (!this.window.isDestroyed()) {
      this.window.webContents.send(IPC.PET_ZOOM, zoom);
    }
  }

  setAlwaysOnTop(alwaysOnTop: boolean): void {
    this.alwaysOnTop = alwaysOnTop;
    if (this.hostReady) {
      this.host?.sendControl({ type: "layer", layer: alwaysOnTop ? "overlay" : "bottom" });
    }
  }

  setInteractive(interactive: boolean): void {
    if (!this.hostReady) return;
    this.host?.sendControl({ type: "interactive", interactive });
  }

  async capturePage(): Promise<NativeImage> {
    return this.window.webContents.capturePage();
  }

  send(channel: string, payload?: unknown): void {
    if (this.window.isDestroyed()) return;
    if (payload === undefined) this.window.webContents.send(channel);
    else this.window.webContents.send(channel, payload);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearRestartTimers();
    this.host?.stop();
    this.host = null;
    this.hostReady = false;
  }

  private async startHost(): Promise<void> {
    if (this.failed || this.disposed) return;
    this.restartScheduled = false;
    const generation = ++this.hostGeneration;
    const host = new PetOverlayHostClient(this.options.binaryPath, {
      onEvent: (event) => {
        if (generation === this.hostGeneration) this.handleHostEvent(event);
      },
      onFailure: (error) => {
        if (generation === this.hostGeneration) this.handleHostFailure(error);
      },
      onLog: (message) => console.log("[PetOverlayHost]", message),
    }, ["--layer", this.alwaysOnTop ? "overlay" : "bottom"]);
    this.host = host;

    try {
      await host.start();
    } catch (error) {
      if (this.host !== host || this.disposed) return;
      this.handleHostFailure(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    if (this.disposed || this.failed || this.host !== host) {
      host.stop();
      return;
    }

    this.hostReady = true;
    this.sendInit();
    host.sendControl({
      type: "layer",
      layer: this.alwaysOnTop ? "overlay" : "bottom",
    });
    host.sendControl({ type: "cursor", cursor: this.cursor });
    host.sendControl({ type: this.visible ? "show" : "hide" });
    this.flushLatestFrame();
    this.emitReady();
    this.scheduleStableReset(generation);
  }

  private scheduleStableReset(generation: number): void {
    if (this.stableTimer) clearTimeout(this.stableTimer);
    this.stableTimer = setTimeout(() => {
      this.stableTimer = null;
      if (generation === this.hostGeneration && this.hostReady) {
        this.restartAttempts = 0;
      }
    }, 10_000);
    this.stableTimer.unref?.();
  }

  private handleHostFailure(error: Error): void {
    if (this.failed || this.disposed || this.restartScheduled) return;
    this.hostReady = false;
    this.cancelPointerButtons();
    if (this.dragging) {
      this.dragging = false;
      this.window.webContents.send(IPC.PET_OVERLAY_DRAG, { phase: "end" });
    }
    const host = this.host;
    this.host = null;
    host?.stop();

    if (this.isUnrecoverable(error) || this.restartAttempts >= MAX_HOST_RESTARTS) {
      this.fail(error);
      return;
    }

    this.restartScheduled = true;
    const delay = HOST_RESTART_DELAYS_MS[
      Math.min(this.restartAttempts, HOST_RESTART_DELAYS_MS.length - 1)
    ];
    this.restartAttempts += 1;
    console.warn(
      `[PetOverlay] host failed (attempt ${this.restartAttempts}/${MAX_HOST_RESTARTS}); retrying in ${delay}ms:`,
      error,
    );
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.restartScheduled = false;
      void this.startHost();
    }, delay);
    this.restartTimer.unref?.();
  }

  private isUnrecoverable(error: Error): boolean {
    return error.message.includes("LAYER_SHELL_UNAVAILABLE")
      || error.message.includes("PROTOCOL_MISMATCH")
      || error.message.includes("HOST_VERSION_MISMATCH");
  }

  private clearRestartTimers(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
    this.restartScheduled = false;
  }

  private handlePaint(image: NativeImage): void {
    if (this.failed || this.disposed) return;
    const size = image.getSize();
    if (size.width !== this.width * this.renderScale || size.height !== this.height * this.renderScale) return;
    const bitmap = image.toBitmap();
    const stride = frameStride(bitmap.length, size.width, size.height);
    if (stride === null) {
      console.warn("[PetOverlay] ignored malformed frame", size, bitmap.length);
      return;
    }
    this.latest = { bitmap, width: size.width, height: size.height };
    if (this.hostReady) this.flushLatestFrame();
  }

  private flushLatestFrame(): void {
    const frame = this.latest;
    const host = this.host;
    if (!frame || !host || !this.hostReady || !this.visible) return;
    const sent = host.sendFrame(
      this.frameSeq++,
      frame.bitmap,
      frame.width,
      frame.height,
    );
    if (sent) {
      this.framesSent += 1;
      this.lastSentSeq = this.frameSeq - 1;
      this.lastSentAt = Date.now();
      this.latest = null;
    } else {
      this.framesDropped += 1;
    }
    if (Date.now() - this.lastStatsAt >= 10_000) {
      this.lastStatsAt = Date.now();
      console.info(
        `[PetOverlay] frames sent=${this.framesSent} dropped=${this.framesDropped} restarts=${this.restartAttempts} latency=${this.lastLatencyMs ?? "?"}ms`,
      );
    }
  }

  private emitReady(): void {
    if (this.readyEmitted || !this.hostReady || !this.pageLoaded) return;
    this.readyEmitted = true;
    this.window.emit("ready-to-show");
  }

  private emitMoved(): void {
    if (this.window.isDestroyed()) return;
    this.window.emit("moved");
  }

  private handleHostEvent(event: HostEvent): void {
    switch (event.type) {
      case "frame_ack": {
        if (event.seq === this.lastSentSeq && this.lastSentAt > 0) {
          this.lastLatencyMs = Date.now() - this.lastSentAt;
        }
        break;
      }
      case "ready":
        if (event.version !== OVERLAY_HOST_VERSION) {
          this.fail(new Error(
            `HOST_VERSION_MISMATCH: host ${event.version}, expected ${OVERLAY_HOST_VERSION}`,
          ));
          return;
        }
        if (event.protocol !== PROTOCOL_VERSION) {
          this.fail(new Error(
            `PROTOCOL_MISMATCH: host ${event.protocol}, Electron ${PROTOCOL_VERSION}`,
          ));
          return;
        }
        break;
      case "pointer":
        this.forwardPointer(event);
        break;
      case "drag":
        this.handleDrag(event);
        break;
      case "position":
        if (!this.hostReady) break;
        if (event.output && event.output !== this.output && this.output && !this.dragging
          && !this.outputs.some((item) => item.name === this.output)) {
          this.restoreOutput ??= this.output;
          this.outputPositions[this.output] = { x: this.x - this.outputOrigin.x, y: this.y - this.outputOrigin.y };
        }
        if (event.output !== undefined) this.output = event.output ?? undefined;
        if (Number.isFinite(event.output_x) && Number.isFinite(event.output_y)) {
          this.outputOrigin = { x: event.output_x!, y: event.output_y! };
        }
        this.x = event.x + this.outputOrigin.x;
        this.y = event.y + this.outputOrigin.y;
        if (this.output) this.outputPositions[this.output] = { x: event.x, y: event.y };
        if (event.scale) this.setRenderScale(event.scale);
        this.emitMoved();
        break;
      case "log":
        console.log("[PetOverlayHost]", event.message);
        break;
      case "error":
        this.handleHostFailure(new Error(`${event.code}: ${event.message}`));
        break;
    }
  }

  private forwardPointer(event: PointerEvent): void {
    if (this.window.isDestroyed()) return;
    // Host pointer coordinates are logical; the offscreen page is rendered at
    // physical pixels so a 2x buffer stays sharp.
    const x = Math.round(event.x * this.renderScale);
    const y = Math.round(event.y * this.renderScale);
    switch (event.event) {
      case "enter":
        this.window.webContents.sendInputEvent({ type: "mouseEnter", x, y });
        break;
      case "leave":
        this.window.webContents.sendInputEvent({ type: "mouseLeave", x, y });
        break;
      case "motion":
        this.window.webContents.sendInputEvent({ type: "mouseMove", x, y });
        break;
      case "down":
      case "up": {
        const button = pointerButtonName(event.button);
        if (!button) return;
        if (event.event === "down") this.pressedButtons.add(button);
        else this.pressedButtons.delete(button);
        const clickCount = event.event === "down"
          ? this.resolveClickCount(button, x, y)
          : this.lastPointerClick?.count ?? 1;
        this.window.webContents.sendInputEvent({
          type: event.event === "down" ? "mouseDown" : "mouseUp",
          x,
          y,
          button,
          clickCount,
        });
        break;
      }
      case "cancel":
        this.cancelPointerButtons(pointerButtonName(event.button) ?? undefined);
        break;
      case "axis": {
        const deltaX = event.delta_x ?? 0;
        const deltaY = event.delta_y ?? 0;
        if (deltaX === 0 && deltaY === 0) return;
        this.window.webContents.sendInputEvent({
          type: "mouseWheel",
          x,
          y,
          deltaX,
          deltaY,
          canScroll: true,
        });
        break;
      }
    }
  }

  private cancelPointerButtons(button?: "left" | "middle" | "right"): void {
    if (this.window.isDestroyed()) { this.pressedButtons.clear(); return; }
    for (const pressed of this.pressedButtons) {
      if (button && pressed !== button) continue;
      // Release outside the page so wl_touch.cancel does not click the pressed menu item.
      this.window.webContents.sendInputEvent({ type: "mouseUp", x: -1, y: -1, button: pressed, clickCount: 1 });
      this.pressedButtons.delete(pressed);
    }
    this.window.webContents.sendInputEvent({ type: "mouseLeave", x: -1, y: -1 });
    this.lastPointerClick = null;
  }

  private resolveClickCount(
    button: "left" | "middle" | "right",
    x: number,
    y: number,
  ): number {
    const result = resolvePointerClickCount(this.lastPointerClick, button, x, y, Date.now());
    this.lastPointerClick = result.state;
    return result.count;
  }

  private handleDrag(event: DragEvent): void {
    if (event.phase === "start") {
      this.dragging = true;
      this.restoreOutput = undefined;
      this.window.webContents.send(IPC.PET_OVERLAY_DRAG, { phase: "start" });
    } else if (event.phase === "end") {
      this.dragging = false;
      this.x = event.x + this.outputOrigin.x;
      this.y = event.y + this.outputOrigin.y;
      this.window.webContents.send(IPC.PET_OVERLAY_DRAG, { phase: "end" });
      this.emitMoved();
    } else {
      this.x = event.x + this.outputOrigin.x;
      this.y = event.y + this.outputOrigin.y;
    }
  }

  private fail(error: Error): void {
    if (this.failed || this.disposed) return;
    this.failed = true;
    console.error("[PetOverlay] failed:", error);
    this.clearRestartTimers();
    this.host?.stop();
    this.host = null;
    this.hostReady = false;
    if (!this.window.isDestroyed()) {
      this.window.emit("pet-overlay-failed", error);
    }
  }
}
