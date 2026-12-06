"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useAtom, useAtomValue, useSetAtom } from "jotai/react";
import { ArrowLeft, ArrowRight, Camera, Circle, FileCode, Keyboard, Maximize, Moon, RotateCw, Smartphone, Square, Sun, Wifi, WifiOff } from "lucide-react";
import { cn } from "@/lib/utils";
import { execCommand, sessionArgs } from "@/lib/exec";
import { getSessionStreamUrl } from "@/lib/dashboard-routes";
import {
  createRightClickGuardState,
  mapCanvasPointToViewport,
  recordRightMouseEvent,
  shouldSynthesizeContextMenuRightClick,
  type DrawnFrame,
} from "@/lib/viewport-pointer";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import {
  currentFrameAtom,
  viewportWidthAtom,
  viewportHeightAtom,
  browserConnectedAtom,
  screencastingAtom,
  recordingAtom,
  castProblemAtom,
  streamEngineAtom,
  streamTabsAtom,
  wsRefAtom,
  activeUrlAtom,
  sendInputAtom,
  type StreamFrame,
} from "@/store/stream";
import { activeSessionNameAtom, activePortAtom } from "@/store/sessions";
import {
  buildKeyboardInputMessage,
  createInputQueue,
  keyModifiers,
  type InputQueue,
} from "@/lib/viewport-keyboard";
import { actionErrorAtom, execErrorText, reportActionErrorAtom } from "@/store/action-error";
import {
  decayVelocity,
  FLING_MIN_SPEED,
  isScrollGesture,
  releaseVelocity,
  speed,
  wheelDelta,
  type TouchSample,
  type Velocity,
} from "@/lib/touch-scroll";

const LIVE_VIEW_ENGINES = new Set(["chrome", "firefox"]);

// Minimum interval between forwarded mouseMoved events (~25/s).
const MOUSEMOVE_INTERVAL_MS = 40;

function cdpModifiers(e: React.MouseEvent | React.WheelEvent): number {
  let m = 0;
  if (e.altKey) m |= 1;
  if (e.ctrlKey) m |= 2;
  if (e.metaKey) m |= 4;
  if (e.shiftKey) m |= 8;
  return m;
}

function cdpButton(btn: number): string {
  switch (btn) {
    case 0: return "left";
    case 1: return "middle";
    case 2: return "right";
    default: return "none";
  }
}

// One touch from pointerdown to release. `deltaX`/`deltaY` hold remote-space
// wheel input not yet sent; `at` is the remote point the wheel is dispatched at.
type TouchScroll = {
  pointerId: number;
  origin: { x: number; y: number };
  samples: TouchSample[];
  scrolling: boolean;
  deltaX: number;
  deltaY: number;
  at: { x: number; y: number } | null;
  frame: number | null;
};

const DIMENSION_PRESETS: { label: string; ratio?: [number, number] }[] = [
  { label: "1:1", ratio: [1, 1] },
  { label: "4:3", ratio: [4, 3] },
  { label: "16:9", ratio: [16, 9] },
  { label: "9:16", ratio: [9, 16] },
  { label: "21:9", ratio: [21, 9] },
];

const DEVICE_PRESETS = [
  { label: "iPhone 15", value: "iPhone 15" },
  { label: "iPhone 16", value: "iPhone 16" },
  { label: "iPhone 16 Pro", value: "iPhone 16 Pro" },
  { label: "iPhone 17", value: "iPhone 17" },
  { label: "iPad", value: "iPad" },
  { label: "iPad Pro", value: "iPad Pro" },
  { label: "Pixel 9", value: "Pixel 9" },
  { label: "Galaxy S25", value: "Galaxy S25" },
];

type ColorScheme = "light" | "dark" | "no-preference";

function computePresetSize(
  ratio: [number, number],
  availableWidth: number,
  availableHeight: number,
): { w: number; h: number } {
  const [rw, rh] = ratio;
  let w = availableWidth;
  let h = Math.round(w * rh / rw);
  if (h > availableHeight) {
    h = availableHeight;
    w = Math.round(h * rw / rh);
  }
  return { w: Math.max(w, 1), h: Math.max(h, 1) };
}

function normalizeUrl(input: string): string {
  const trimmed = input.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

export function Viewport() {
  const frame = useAtomValue(currentFrameAtom);
  const viewportWidth = useAtomValue(viewportWidthAtom);
  const viewportHeight = useAtomValue(viewportHeightAtom);
  const browserConnected = useAtomValue(browserConnectedAtom);
  const screencasting = useAtomValue(screencastingAtom);
  const recording = useAtomValue(recordingAtom);
  const castProblem = useAtomValue(castProblemAtom);
  const engine = useAtomValue(streamEngineAtom);
  const tabs = useAtomValue(streamTabsAtom);
  const ws = useAtomValue(wsRefAtom);
  const url = useAtomValue(activeUrlAtom);
  const sessionName = useAtomValue(activeSessionNameAtom);
  const streamPort = useAtomValue(activePortAtom);
  const sendInput = useSetAtom(sendInputAtom);
  const activeTabId = tabs.find((t) => t.active)?.tabId ?? "";
  const [actionError, setActionError] = useAtom(actionErrorAtom);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rightClickGuardRef = useRef(createRightClickGuardState());
  const drawnFrameRef = useRef<DrawnFrame | null>(null);
  const decodeSeqRef = useRef(0);
  const drawnSeqRef = useRef(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasAreaRef = useRef<HTMLDivElement>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  const [addressValue, setAddressValue] = useState(url);
  const [navigating, setNavigating] = useState(false);
  const [canvasArea, setCanvasArea] = useState({ width: 0, height: 0 });
  const [customDialogOpen, setCustomDialogOpen] = useState(false);
  const [customValue, setCustomValue] = useState("");
  const customInputRef = useRef<HTMLInputElement>(null);
  const [recordDialogOpen, setRecordDialogOpen] = useState(false);
  const [recordPath, setRecordPath] = useState("recording.webm");
  const recordInputRef = useRef<HTMLInputElement>(null);
  const [activeDevice, setActiveDevice] = useState<string | null>(null);
  const [colorScheme, setColorScheme] = useState<ColorScheme>("no-preference");
  const [offline, setOffline] = useState(false);

  useEffect(() => {
    if (customDialogOpen) {
      requestAnimationFrame(() => customInputRef.current?.select());
    }
  }, [customDialogOpen]);

  useEffect(() => {
    if (recordDialogOpen) {
      requestAnimationFrame(() => recordInputRef.current?.select());
    }
  }, [recordDialogOpen]);

  useEffect(() => {
    setAddressValue(url);
  }, [url]);

  useEffect(() => {
    setActiveDevice(null);
    setColorScheme("no-preference");
    setOffline(false);
    drawnFrameRef.current = null;
    rightClickGuardRef.current = createRightClickGuardState();
  }, [sessionName]);

  useEffect(() => {
    const el = canvasAreaRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setCanvasArea({ width: Math.floor(width), height: Math.floor(height) });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const reportActionError = useSetAtom(reportActionErrorAtom);
  const runCmd = useCallback(
    async (...args: string[]) => {
      const result = await execCommand(sessionArgs(sessionName, ...args));
      if (!result.success) {
        reportActionError(execErrorText(result) || `Action failed: ${args.join(" ")}`);
      }
      return result;
    },
    [sessionName, reportActionError],
  );

  const handleNavigate = useCallback(async () => {
    if (!addressValue.trim() || navigating) return;

    addressRef.current?.blur();

    const target = normalizeUrl(addressValue);
    const previousUrl = url;
    setAddressValue(target);
    setNavigating(true);
    try {
      const result = await runCmd("navigate", target);
      if (!result.success) {
        setAddressValue(previousUrl || "about:blank");
      }
    } catch {
      setAddressValue(previousUrl || "about:blank");
    } finally {
      setNavigating(false);
    }
  }, [addressValue, navigating, runCmd, url]);

  const drawFrame = useCallback((next: StreamFrame) => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const seq = ++decodeSeqRef.current;
    const bin = atob(next.data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);

    createImageBitmap(new Blob([bytes], { type: "image/jpeg" })).then((bmp) => {
      if (seq < drawnSeqRef.current) {
        bmp.close();
        return;
      }
      drawnSeqRef.current = seq;
      canvas.width = bmp.width;
      canvas.height = bmp.height;
      const ctx = canvas.getContext("2d");
      if (ctx) ctx.drawImage(bmp, 0, 0);
      bmp.close();
      drawnFrameRef.current =
        next.deviceWidth > 0 && next.deviceHeight > 0
          ? {
              width: next.deviceWidth,
              height: next.deviceHeight,
              pageScaleFactor: next.pageScaleFactor > 0 ? next.pageScaleFactor : 1,
            }
          : null;
    });
  }, []);

  useEffect(() => {
    if (frame) {
      drawFrame(frame);
    }
  }, [frame, drawFrame]);

  const isFit =
    canvasArea.width > 0 &&
    viewportWidth === canvasArea.width &&
    viewportHeight === canvasArea.height;

  const handleFit = useCallback(() => {
    if (canvasArea.width <= 0) return;
    const w = canvasArea.width;
    const h = canvasArea.height;
    if (w > 0 && h > 0) {
      runCmd("set", "viewport", String(w), String(h));
    }
  }, [canvasArea, runCmd]);

  const handlePreset = useCallback(
    (ratio: [number, number]) => {
      if (canvasArea.width <= 0) return;
      const avail = { w: canvasArea.width, h: canvasArea.height };
      const { w, h } = computePresetSize(ratio, avail.w, avail.h);
      runCmd("set", "viewport", String(w), String(h));
    },
    [canvasArea, runCmd],
  );

  const submitCustomDimensions = useCallback(() => {
    setCustomDialogOpen(false);
    const match = customValue.trim().match(/^(\d+)\s*[x,\s]\s*(\d+)$/);
    if (!match) return;
    const w = parseInt(match[1], 10);
    const h = parseInt(match[2], 10);
    if (w > 0 && h > 0) {
      runCmd("set", "viewport", String(w), String(h));
    }
  }, [customValue, runCmd]);

  const handleRecordStart = useCallback(async () => {
    const path = recordPath.trim();
    if (!path) return;
    setRecordDialogOpen(false);
    await execCommand(sessionArgs(sessionName, "record", "start", path));
  }, [recordPath, sessionName]);

  const handleRecordStop = useCallback(async () => {
    await execCommand(sessionArgs(sessionName, "record", "stop"));
  }, [sessionName]);

  const handleSetDevice = useCallback(async (device: string) => {
    setActiveDevice(device);
    await execCommand(sessionArgs(sessionName, "set", "device", device));
  }, [sessionName]);

  const handleResetDevice = useCallback(async () => {
    setActiveDevice(null);
    if (canvasArea.width > 0 && canvasArea.height > 0) {
      await runCmd("set", "viewport", String(canvasArea.width), String(canvasArea.height));
    }
  }, [canvasArea.width, canvasArea.height, runCmd]);

  const handleSetColorScheme = useCallback(async (scheme: ColorScheme) => {
    setColorScheme(scheme);
    const args = sessionArgs(sessionName, "set", "media");
    if (scheme !== "no-preference") args.push(scheme);
    await execCommand(args);
  }, [sessionName]);

  const handleToggleOffline = useCallback(async () => {
    const next = !offline;
    setOffline(next);
    const args = sessionArgs(sessionName, "set", "offline");
    if (!next) args.push("off");
    await execCommand(args);
  }, [offline, sessionName]);

  // Screen px -> remote CSS px per axis for the canvas as drawn, using the
  // same frame metrics as mapCanvasPointToViewport. Touch scroll deltas and
  // fling velocity use it.
  const remoteScale = useCallback(
    (canvas: HTMLCanvasElement) => {
      const drawn = drawnFrameRef.current;
      const pageScale = drawn?.pageScaleFactor ?? 1;
      const targetWidth = drawn?.width ?? viewportWidth;
      const targetHeight = drawn?.height ?? viewportHeight;
      const rect = canvas.getBoundingClientRect();
      return {
        rect,
        x: targetWidth / rect.width / pageScale,
        y: targetHeight / rect.height / pageScale,
      };
    },
    [viewportWidth, viewportHeight],
  );

  const toViewport = useCallback(
    (e: { clientX: number; clientY: number }): { x: number; y: number } | null => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      return mapCanvasPointToViewport(
        e.clientX,
        e.clientY,
        canvas.getBoundingClientRect(),
        drawnFrameRef.current,
        viewportWidth,
        viewportHeight,
      );
    },
    [viewportWidth, viewportHeight],
  );

  const sendInputRef = useRef(sendInput);
  sendInputRef.current = sendInput;
  const targetContextRef = useRef({ sessionName, streamPort, activeTabId, ws });
  targetContextRef.current = { sessionName, streamPort, activeTabId, ws };
  const inputQueueRef = useRef<InputQueue | null>(null);
  if (!inputQueueRef.current) {
    inputQueueRef.current = createInputQueue((msg) => sendInputRef.current(msg));
  }
  useEffect(() => {
    inputQueueRef.current?.reset();
  }, [sessionName, streamPort, activeTabId, ws]);
  const enqueueInput = useCallback((msg: Record<string, unknown>) => {
    inputQueueRef.current?.enqueue(msg);
  }, []);

  // Coalesce mouseMoved events: a sweep fires 60-125 events/s and Chrome
  // needs ~a frame tick per event, so an unthrottled flood builds a backlog
  // that a following click waits behind. Only the latest position matters.
  const moveThrottleRef = useRef<{
    last: number;
    timer: ReturnType<typeof setTimeout> | null;
    pending: Record<string, unknown> | null;
  }>({ last: 0, timer: null, pending: null });

  useEffect(() => {
    const state = moveThrottleRef.current;
    return () => {
      if (state.timer) clearTimeout(state.timer);
    };
  }, []);

  // Send a held-back move before a press or release so the page sees the
  // pointer at its last position, with the old button state, first.
  const flushPendingMove = useCallback(() => {
    const state = moveThrottleRef.current;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    const pending = state.pending;
    state.pending = null;
    if (pending) {
      state.last = performance.now();
      enqueueInput(pending);
    }
  }, [enqueueInput]);

  const buildMouseMessage = useCallback(
    (e: React.MouseEvent, eventType: string): Record<string, unknown> | null => {
      const pos = toViewport(e);
      if (!pos) return null;
      const buttons = e.buttons;
      const button =
        eventType === "mouseMoved"
          ? buttons & 1
            ? "left"
            : buttons & 2
              ? "right"
              : buttons & 4
                ? "middle"
                : "none"
          : cdpButton(e.button);
      return {
        type: "input_mouse",
        eventType,
        x: pos.x,
        y: pos.y,
        button,
        buttons,
        clickCount: eventType === "mousePressed" ? 1 : 0,
        modifiers: cdpModifiers(e),
      };
    },
    [toViewport],
  );

  const handleMouseEvent = useCallback(
    (e: React.MouseEvent, eventType: string) => {
      const msg = buildMouseMessage(e, eventType);
      if (!msg) return;
      recordRightMouseEvent(
        rightClickGuardRef.current,
        eventType,
        e.button,
        Date.now(),
      );
      flushPendingMove();
      enqueueInput(msg);
    },
    [buildMouseMessage, flushPendingMove, enqueueInput],
  );

  const handleMouseMove = useCallback(
    (e: React.MouseEvent) => {
      const msg = buildMouseMessage(e, "mouseMoved");
      if (!msg) return;
      const state = moveThrottleRef.current;
      const elapsed = performance.now() - state.last;
      if (elapsed >= MOUSEMOVE_INTERVAL_MS && !state.timer) {
        state.last = performance.now();
        enqueueInput(msg);
        return;
      }
      state.pending = msg;
      if (!state.timer) {
        state.timer = setTimeout(() => {
          state.timer = null;
          const pending = state.pending;
          state.pending = null;
          if (pending) {
            state.last = performance.now();
            enqueueInput(pending);
          }
        }, Math.max(0, MOUSEMOVE_INTERVAL_MS - elapsed));
      }
    },
    [buildMouseMessage, enqueueInput],
  );

  const handleContextMenu = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      if (
        !shouldSynthesizeContextMenuRightClick(
          rightClickGuardRef.current,
          e.buttons,
          Date.now(),
        )
      ) {
        return;
      }
      const pos = toViewport(e);
      if (!pos) return;
      const modifiers = cdpModifiers(e);
      enqueueInput({
        type: "input_mouse",
        eventType: "mousePressed",
        x: pos.x,
        y: pos.y,
        button: "right",
        buttons: 2,
        clickCount: 1,
        modifiers,
      });
      enqueueInput({
        type: "input_mouse",
        eventType: "mouseReleased",
        x: pos.x,
        y: pos.y,
        button: "right",
        buttons: 0,
        clickCount: 0,
        modifiers,
      });
    },
    [toViewport, enqueueInput],
  );

  const handleWheel = useCallback(
    (e: React.WheelEvent) => {
      const pos = toViewport(e);
      if (!pos) return;
      enqueueInput({
        type: "input_mouse",
        eventType: "mouseWheel",
        x: pos.x,
        y: pos.y,
        button: "none",
        clickCount: 0,
        deltaX: e.deltaX,
        deltaY: e.deltaY,
        modifiers: cdpModifiers(e),
      });
    },
    [toViewport, enqueueInput],
  );

  // A finger drag scrolls the remote page: touch has no wheel events, so
  // without this a phone drag did nothing. A touch that stays inside the slop
  // is left alone, and the browser's own mouse events turn it into a click.
  // The canvas is `touch-none`, so the browser does not pan the dashboard.
  const touchScrollRef = useRef<TouchScroll | null>(null);

  const sendWheel = useCallback(
    (at: { x: number; y: number }, deltaX: number, deltaY: number) => {
      enqueueInput({
        type: "input_mouse",
        eventType: "mouseWheel",
        x: at.x,
        y: at.y,
        button: "none",
        clickCount: 0,
        deltaX,
        deltaY,
        modifiers: 0,
      });
    },
    [enqueueInput],
  );

  const stopTouchScroll = useCallback(() => {
    const s = touchScrollRef.current;
    if (s?.frame != null) cancelAnimationFrame(s.frame);
    touchScrollRef.current = null;
  }, []);

  useEffect(() => () => stopTouchScroll(), [stopTouchScroll]);

  // Sends the drag accumulated since the last frame, so a burst of pointer
  // moves reaches the remote page as one wheel event per frame.
  const flushDrag = useCallback(
    (s: TouchScroll) => {
      if (s.at && (s.deltaX !== 0 || s.deltaY !== 0)) {
        sendWheel(s.at, s.deltaX, s.deltaY);
      }
      s.deltaX = 0;
      s.deltaY = 0;
    },
    [sendWheel],
  );

  // Folds one pointer position into the drag. Returns false while the touch is
  // still inside the slop, so a tap never scrolls.
  const applyDrag = useCallback(
    (s: TouchScroll, canvas: HTMLCanvasElement, x: number, y: number, t: number) => {
      const prev = s.samples[s.samples.length - 1];
      s.samples.push({ x, y, t });
      while (s.samples.length > 2 && t - s.samples[0].t > 150) s.samples.shift();

      const wasScrolling = s.scrolling;
      if (!wasScrolling) {
        if (!isScrollGesture(x - s.origin.x, y - s.origin.y)) return false;
        s.scrolling = true;
      }
      // The first move past the slop carries the whole travel from the origin,
      // so the content stays under the finger from the first pixel.
      const from = wasScrolling ? prev : s.origin;
      const scale = remoteScale(canvas);
      s.deltaX += wheelDelta(x - from.x, scale.x);
      s.deltaY += wheelDelta(y - from.y, scale.y);
      s.at = toViewport({ clientX: x, clientY: y });
      return true;
    },
    [remoteScale, toViewport],
  );

  const requestFlush = useCallback(
    (s: TouchScroll) => {
      if (s.frame !== null) return;
      s.frame = requestAnimationFrame(() => {
        s.frame = null;
        flushDrag(s);
      });
    },
    [flushDrag],
  );

  // Coasts after a fast release, decaying until the speed drops below the
  // threshold. Each frame sends the distance covered since the last frame.
  const startFling = useCallback(
    (s: TouchScroll, release: Velocity, scale: { x: number; y: number }) => {
      let velocity = release;
      let last = performance.now();
      const step = (now: number) => {
        const dt = now - last;
        last = now;
        if (s.at) {
          sendWheel(
            s.at,
            wheelDelta(velocity.x * dt, scale.x),
            wheelDelta(velocity.y * dt, scale.y),
          );
        }
        velocity = decayVelocity(velocity, dt);
        if (speed(velocity) < FLING_MIN_SPEED) {
          s.frame = null;
          if (touchScrollRef.current === s) touchScrollRef.current = null;
          return;
        }
        s.frame = requestAnimationFrame(step);
      };
      s.frame = requestAnimationFrame(step);
    },
    [sendWheel],
  );

  const handleTouchStart = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (e.pointerType !== "touch" || !e.isPrimary) return;
      // A new touch stops any fling still coasting from the last one.
      stopTouchScroll();
      e.currentTarget.setPointerCapture(e.pointerId);
      touchScrollRef.current = {
        pointerId: e.pointerId,
        origin: { x: e.clientX, y: e.clientY },
        samples: [{ x: e.clientX, y: e.clientY, t: performance.now() }],
        scrolling: false,
        deltaX: 0,
        deltaY: 0,
        at: null,
        frame: null,
      };
    },
    [stopTouchScroll],
  );

  const handleTouchMove = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      const s = touchScrollRef.current;
      const canvas = canvasRef.current;
      if (!s || !canvas || e.pointerId !== s.pointerId) return;
      if (applyDrag(s, canvas, e.clientX, e.clientY, performance.now())) {
        requestFlush(s);
      }
    },
    [applyDrag, requestFlush],
  );

  const handleTouchEnd = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      const s = touchScrollRef.current;
      const canvas = canvasRef.current;
      if (!s || e.pointerId !== s.pointerId) return;
      if (!s.scrolling || !canvas) {
        touchScrollRef.current = null;
        return;
      }
      const now = performance.now();
      applyDrag(s, canvas, e.clientX, e.clientY, now);
      if (s.frame !== null) cancelAnimationFrame(s.frame);
      s.frame = null;
      flushDrag(s);
      const release = releaseVelocity(s.samples);
      if (speed(release) < FLING_MIN_SPEED) {
        touchScrollRef.current = null;
        return;
      }
      startFling(s, release, remoteScale(canvas));
    },
    [applyDrag, flushDrag, remoteScale, startFling],
  );

  // Phones have no physical keys to fire keydown on the canvas, and the
  // on-screen keyboard only opens for a focused text field. A hidden textarea
  // takes the focus instead, and its beforeinput events carry the text.
  const [touchInput, setTouchInput] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(pointer: coarse)");
    const update = () => setTouchInput(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);

  const sendKeyTap = useCallback(
    (key: string, keyCode: number, text?: string) => {
      const base = { type: "input_keyboard", key, code: key, windowsVirtualKeyCode: keyCode, modifiers: 0 };
      enqueueInput({ ...base, eventType: text ? "keyDown" : "rawKeyDown", text });
      enqueueInput({ ...base, eventType: "keyUp" });
    },
    [enqueueInput],
  );

  const typingRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = typingRef.current;
    if (!el) return;
    const onBeforeInput = (e: InputEvent) => {
      // The textarea never keeps text: everything is forwarded to the remote
      // page, which owns the focused field.
      e.preventDefault();
      switch (e.inputType) {
        case "insertText":
        case "insertReplacementText":
          if (e.data) enqueueInput({ type: "input_insert_text", text: e.data });
          break;
        case "insertLineBreak":
        case "insertParagraph":
          sendKeyTap("Enter", 13, "\r");
          break;
        case "deleteContentBackward":
          sendKeyTap("Backspace", 8, "\b");
          break;
      }
    };
    el.addEventListener("beforeinput", onBeforeInput);
    return () => el.removeEventListener("beforeinput", onBeforeInput);
  }, [touchInput, enqueueInput, sendKeyTap]);

  // Called from a click handler: iOS only opens the keyboard for a focus that
  // happens inside a user gesture.
  const toggleTouchKeyboard = useCallback(() => {
    const el = typingRef.current;
    if (!el) return;
    if (document.activeElement === el) el.blur();
    else el.focus();
  }, []);

  const dispatchKey = useCallback(
    (e: KeyboardEvent, eventType: string) => {
      enqueueInput(buildKeyboardInputMessage(e, eventType));
    },
    [enqueueInput],
  );

  useEffect(() => {
    const forwardPasteShortcut = (e: KeyboardEvent) => {
      const fallback = buildKeyboardInputMessage(e, "rawKeyDown");
      const readText = navigator.clipboard?.readText?.bind(navigator.clipboard);
      if (!readText) {
        enqueueInput(fallback);
        return;
      }
      const origin = { ...targetContextRef.current };
      const isSameTarget = () => {
        const cur = targetContextRef.current;
        return (
          cur.sessionName === origin.sessionName &&
          cur.streamPort === origin.streamPort &&
          cur.activeTabId === origin.activeTabId &&
          cur.ws === origin.ws &&
          cur.ws?.readyState === WebSocket.OPEN
        );
      };
      void inputQueueRef.current?.enqueueAsync(async () => {
        try {
          const text = await readText();
          if (!isSameTarget()) return null;
          return text ? { type: "input_insert_text", text } : fallback;
        } catch {
          return isSameTarget() ? fallback : null;
        }
      });
    };

    const handler = (e: KeyboardEvent) => {
      if (document.activeElement !== canvasRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      const isShortcut =
        (e.ctrlKey || e.metaKey) && !e.altKey && e.key.length === 1;
      if (e.type === "keydown" && isShortcut) {
        const key = e.key.toLowerCase();
        if (key === "v") {
          forwardPasteShortcut(e);
          return;
        }
        if (key === "c") {
          dispatchKey(e, "rawKeyDown");
          if (engine !== "firefox") {
            enqueueInput({ type: "input_read_clipboard" });
          }
          return;
        }
        if (key === "x") {
          if (engine === "firefox") {
            dispatchKey(e, "rawKeyDown");
          } else {
            enqueueInput({
              type: "input_read_clipboard",
              cut: true,
              modifiers: keyModifiers(e),
            });
          }
          return;
        }
      }
      dispatchKey(e, e.type === "keydown" ? "keyDown" : "keyUp");
    };
    window.addEventListener("keydown", handler, true);
    window.addEventListener("keyup", handler, true);
    return () => {
      window.removeEventListener("keydown", handler, true);
      window.removeEventListener("keyup", handler, true);
    };
  }, [dispatchKey, enqueueInput, engine]);

  return (
    <div ref={containerRef} className="relative flex h-full flex-col">
      {touchInput && (
        <textarea
          ref={typingRef}
          aria-label="Text for the remote page"
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          className="absolute bottom-0 left-0 h-px w-px resize-none opacity-0"
        />
      )}
      {browserConnected && (
        <>
          <div className="flex shrink-0 items-center gap-1.5 px-2 py-1.5">
            <TooltipProvider delayDuration={300}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={() => runCmd("back")}
                    aria-label="Back"
                    className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <ArrowLeft className="size-4" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="bottom"><p>Back</p></TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={() => runCmd("forward")}
                    aria-label="Forward"
                    className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <ArrowRight className="size-4" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="bottom"><p>Forward</p></TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={() => runCmd("reload")}
                    aria-label="Refresh"
                    className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <RotateCw className="size-3.5" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="bottom"><p>Refresh</p></TooltipContent>
              </Tooltip>
            </TooltipProvider>
            <div className="flex min-w-0 flex-1 items-center rounded-md bg-muted px-2.5 py-1">
              <input
                ref={addressRef}
                type="text"
                value={addressValue}
                onChange={(e) => setAddressValue(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault();
                    handleNavigate();
                  }
                }}
                className={cn(
                  "w-full bg-transparent font-mono text-base text-muted-foreground outline-none placeholder:text-muted-foreground/50 sm:text-xs",
                  navigating && "opacity-50",
                )}
                placeholder="Enter URL..."
                spellCheck={false}
              />
            </div>
            <TooltipProvider delayDuration={300}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={() => runCmd("snapshot")}
                    aria-label="Snapshot"
                    className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <FileCode className="size-4" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="bottom"><p>Snapshot</p></TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={() => runCmd("screenshot")}
                    aria-label="Screenshot"
                    className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <Camera className="size-4" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="bottom"><p>Screenshot</p></TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={recording ? handleRecordStop : () => setRecordDialogOpen(true)}
                    aria-label={recording ? "Stop recording" : "Record"}
                    className={cn(
                      "shrink-0 rounded p-1 transition-colors",
                      recording
                        ? "text-destructive hover:bg-destructive/10"
                        : "text-muted-foreground hover:bg-muted hover:text-foreground",
                    )}
                  >
                    {recording ? <Square className="size-3.5" /> : <Circle className="size-4" />}
                  </button>
                </TooltipTrigger>
                <TooltipContent side="bottom"><p>{recording ? "Stop recording" : "Record"}</p></TooltipContent>
              </Tooltip>
              {!isFit && canvasArea.width > 0 && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label="Fit page to screen"
                      onClick={handleFit}
                      className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground md:hidden"
                    >
                      <Maximize className="size-4" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom"><p>Fit to screen</p></TooltipContent>
                </Tooltip>
              )}
              {touchInput && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label="Show keyboard"
                      onClick={toggleTouchKeyboard}
                      className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                      <Keyboard className="size-4" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom"><p>Keyboard</p></TooltipContent>
                </Tooltip>
              )}
            </TooltipProvider>
          </div>
          <Separator />
        </>
      )}

      <div ref={canvasAreaRef} className="flex min-h-0 flex-1 items-center justify-center">
        {frame ? (
          <canvas
            ref={canvasRef}
            tabIndex={0}
            className="max-h-full max-w-full touch-none object-contain outline-none"
            onPointerDown={handleTouchStart}
            onPointerMove={handleTouchMove}
            onPointerUp={handleTouchEnd}
            onPointerCancel={stopTouchScroll}
            onMouseMove={handleMouseMove}
            onMouseDown={(e) => {
              canvasRef.current?.focus();
              handleMouseEvent(e, "mousePressed");
            }}
            onMouseUp={(e) => handleMouseEvent(e, "mouseReleased")}
            onWheel={handleWheel}
            onContextMenu={handleContextMenu}
          />
        ) : (
          <div className="text-center text-sm text-muted-foreground">
            {browserConnected
              ? LIVE_VIEW_ENGINES.has(engine)
                ? castProblem === "tabHidden"
                  ? "The tab is hidden in Chrome, so it is not painting. Show it in Chrome or switch to it with agent-browser tab."
                  : castProblem === "stalled"
                    ? "Chrome has sent no frames for this tab yet."
                    : "Waiting for frames..."
                : `Screencast not available for ${engine}`
              : "No browser connected"}
          </div>
        )}
      </div>

      <Separator />
      <div className="flex shrink-0 items-center gap-2 px-3 py-2">
        <div
          className={cn(
            "size-2 rounded-full",
            browserConnected ? "bg-success" : "bg-destructive",
          )}
        />
        <span className="text-xs text-muted-foreground">
          {browserConnected
            ? screencasting
              ? "Live"
              : "Connected"
            : "Disconnected"}
        </span>
        {browserConnected && (
          <span className="hidden min-w-0 truncate text-xs text-muted-foreground/60 font-mono sm:block">
            {getSessionStreamUrl(streamPort)}
          </span>
        )}
        <div className="ml-auto flex items-center gap-2">
          {browserConnected && (
            <>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Badge
                    variant="outline"
                    className="flex h-4 cursor-pointer items-center gap-1 px-1.5 text-[10px] hover:bg-muted"
                  >
                    {colorScheme === "dark" ? (
                      <Moon className="size-2.5" />
                    ) : (
                      <Sun className="size-2.5" />
                    )}
                    {colorScheme === "dark" ? "Dark" : colorScheme === "light" ? "Light" : "System"}
                  </Badge>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" side="top">
                  <DropdownMenuLabel className="text-xs">Color Scheme</DropdownMenuLabel>
                  <DropdownMenuItem
                    onClick={() => handleSetColorScheme("no-preference")}
                    className={cn("text-xs", colorScheme === "no-preference" && "font-semibold")}
                  >
                    System
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => handleSetColorScheme("light")}
                    className={cn("text-xs", colorScheme === "light" && "font-semibold")}
                  >
                    <Sun className="mr-1.5 size-3" />
                    Light
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => handleSetColorScheme("dark")}
                    className={cn("text-xs", colorScheme === "dark" && "font-semibold")}
                  >
                    <Moon className="mr-1.5 size-3" />
                    Dark
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>

              <Badge
                variant="outline"
                onClick={handleToggleOffline}
                className={cn(
                  "flex h-4 cursor-pointer items-center gap-1 px-1.5 text-[10px] hover:bg-muted",
                  offline && "border-destructive/50 bg-destructive/10 text-destructive hover:bg-destructive/20",
                )}
              >
                {offline ? <WifiOff className="size-2.5" /> : <Wifi className="size-2.5" />}
                {offline ? "Offline" : "Online"}
              </Badge>
            </>
          )}

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Badge
                variant="outline"
                className="flex h-4 cursor-pointer items-center gap-1 px-1.5 text-[10px] tabular-nums hover:bg-muted"
              >
                {activeDevice && <Smartphone className="size-2.5" />}
                {activeDevice ?? `${viewportWidth} x ${viewportHeight}`}
              </Badge>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" side="top">
              <DropdownMenuLabel className="text-xs">Aspect Ratio</DropdownMenuLabel>
              {DIMENSION_PRESETS.map((p) => (
                <DropdownMenuItem
                  key={p.label}
                  onClick={() => handlePreset(p.ratio!)}
                  className="text-xs"
                >
                  {p.label}
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="text-xs">Devices</DropdownMenuLabel>
              {DEVICE_PRESETS.map((d) => (
                <DropdownMenuItem
                  key={d.value}
                  onClick={() => handleSetDevice(d.value)}
                  className={cn("text-xs", activeDevice === d.value && "font-semibold")}
                >
                  <Smartphone className="mr-1.5 size-3" />
                  {d.label}
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              {!isFit && (
                <DropdownMenuItem onClick={handleFit} className="text-xs">
                  <Maximize className="mr-1.5 size-3" />
                  Fit
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                onClick={() => {
                  setCustomValue(`${viewportWidth} x ${viewportHeight}`);
                  setCustomDialogOpen(true);
                }}
                className="text-xs"
              >
                Custom...
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <Dialog open={customDialogOpen} onOpenChange={setCustomDialogOpen}>
        <DialogContent className="max-w-xs">
          <DialogHeader>
            <DialogTitle>Custom Dimensions</DialogTitle>
          </DialogHeader>
          <input
            ref={customInputRef}
            type="text"
            value={customValue}
            onChange={(e) => setCustomValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                submitCustomDimensions();
              }
            }}
            placeholder="1280 x 720"
            className="h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm outline-none focus:ring-1 focus:ring-ring"
          />
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setCustomDialogOpen(false)}>
              Cancel
            </Button>
            <Button size="sm" onClick={submitCustomDimensions}>
              Apply
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={recordDialogOpen} onOpenChange={setRecordDialogOpen}>
        <DialogContent className="max-w-xs">
          <DialogHeader>
            <DialogTitle>Start Recording</DialogTitle>
          </DialogHeader>
          <input
            ref={recordInputRef}
            type="text"
            value={recordPath}
            onChange={(e) => setRecordPath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                handleRecordStart();
              }
            }}
            placeholder="recording.webm"
            className="h-9 w-full rounded-md border border-input bg-transparent px-3 font-mono text-sm outline-none focus:ring-1 focus:ring-ring"
          />
          <p className="text-xs text-muted-foreground">
            Output path for the WebM video file.
          </p>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setRecordDialogOpen(false)}>
              Cancel
            </Button>
            <Button size="sm" onClick={handleRecordStart} disabled={!recordPath.trim()}>
              Record
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {actionError && (
        <div className="absolute bottom-3 right-3 z-50 flex items-center gap-2 rounded-md bg-destructive px-3 py-2 text-xs text-destructive-foreground shadow-lg">
          <span className="max-w-md truncate">{actionError}</span>
          <button type="button" onClick={() => setActionError(null)} className="shrink-0">
            ×
          </button>
        </div>
      )}
    </div>
  );
}
