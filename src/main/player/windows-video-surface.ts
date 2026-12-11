import type { VideoSurfaceBounds } from '../../shared/types';

type Koffi = typeof import('koffi');
let clientRect: ReturnType<Koffi['struct']> | undefined;

function loadWindowsBindings() {
  const { load, pointer, proto, register, struct, unregister } = require('koffi') as Koffi;
  const user32 = load('user32.dll');
  const controls = load('comctl32.dll');
  const gdi = load('gdi32.dll');
  clientRect ??= struct('NebulaClientRect', { left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' });
  const subclassProc = pointer(proto('__stdcall', null, 'intptr_t',
    ['uintptr_t', 'uint32_t', 'uintptr_t', 'intptr_t', 'uintptr_t', 'uintptr_t']));
  return {
    subclassProc, register, unregister,
    setWindowSubclass: controls.func('__stdcall', 'SetWindowSubclass', 'int', ['uintptr_t', subclassProc, 'uintptr_t', 'uintptr_t']),
    removeWindowSubclass: controls.func('__stdcall', 'RemoveWindowSubclass', 'int', ['uintptr_t', subclassProc, 'uintptr_t']),
    defSubclassProc: controls.func('intptr_t __stdcall DefSubclassProc(uintptr_t, uint32_t, uintptr_t, intptr_t)'),
    createWindow: user32.func('uintptr_t __stdcall CreateWindowExW(uint32_t, str16, str16, uint32_t, int, int, int, int, uintptr_t, uintptr_t, uintptr_t, uintptr_t)'),
    getClientRect: user32.func('int __stdcall GetClientRect(uintptr_t, _Out_ NebulaClientRect *)'),
    setWindowPos: user32.func('int __stdcall SetWindowPos(uintptr_t, uintptr_t, int, int, int, int, uint32_t)'),
    showWindow: user32.func('int __stdcall ShowWindow(uintptr_t, int)'),
    setWindowRgn: user32.func('int __stdcall SetWindowRgn(uintptr_t, uintptr_t, int)'),
    createRectRgn: gdi.func('uintptr_t __stdcall CreateRectRgn(int, int, int, int)'),
    deleteObject: gdi.func('int __stdcall DeleteObject(uintptr_t)'),
  };
}

let bindings: ReturnType<typeof loadWindowsBindings> | undefined;

const WS_CHILD = 0x40000000;
const WS_CLIPCHILDREN = 0x02000000;
const SS_BLACKRECT = 0x00000004;
const SS_NOTIFY = 0x00000100;
const WM_NCDESTROY = 0x0082;
const WM_LBUTTONDOWN = 0x0201;
const WM_LBUTTONUP = 0x0202;
const WM_LBUTTONDBLCLK = 0x0203;
const WM_MOUSEWHEEL = 0x020a;

type SurfaceInput = 'click' | 'ArrowUp' | 'ArrowDown';
const SWP_NOACTIVATE = 0x0010;
const SWP_SHOWWINDOW = 0x0040;

export class WindowsVideoSurface {
  readonly wid: string;
  private readonly native: NonNullable<typeof bindings>;
  private readonly parent: bigint;
  private readonly hwnd: number | bigint;
  private geometry: string | null = null;
  private clip: string | null = null;

  constructor(nativeHandle: Buffer, onInput: (code: SurfaceInput) => void) {
    // A failed native load must leave the next playback attempt free to retry.
    this.native = bindings ??= loadWindowsBindings();
    this.parent = nativeHandle.readBigUInt64LE();
    // mpv reparents its own video window to this child and resizes to fill it.
    this.hwnd = this.native.createWindow(0, 'Static', '', WS_CHILD | WS_CLIPCHILDREN | SS_BLACKRECT | SS_NOTIFY,
      0, 0, 1, 1, this.parent, 0, 0, 0);
    if (!this.hwnd) throw new Error('无法创建页面内的视频区域');
    // mpv expects an unsigned 32-bit HWND on Windows.
    this.wid = BigInt.asUintN(32, BigInt(this.hwnd)).toString();
    this.listenForInput(onInput);
  }

  private listenForInput(onInput: (code: SurfaceInput) => void): void {
    const { subclassProc, register, unregister, setWindowSubclass, removeWindowSubclass, defSubclassProc } = this.native;
    let pressed = false;
    const dispatch = (code: SurfaceInput) => queueMicrotask(() => onInput(code));
    const callback = register((hwnd: number | bigint, message: number, wParam: number | bigint, lParam: number | bigint) => {
      switch (message) {
        case WM_LBUTTONDOWN:
        case WM_LBUTTONDBLCLK:
          pressed = true;
          return 0;
        case WM_LBUTTONUP:
          if (pressed) dispatch('click');
          pressed = false;
          return 0;
        case WM_MOUSEWHEEL: {
          const delta = BigInt.asIntN(16, BigInt(wParam) >> 16n);
          if (delta) dispatch(delta > 0 ? 'ArrowUp' : 'ArrowDown');
          return 0;
        }
        case WM_NCDESTROY:
          removeWindowSubclass(hwnd, callback, 1);
          queueMicrotask(() => unregister(callback));
          break;
      }
      return defSubclassProc(hwnd, message, wParam, lParam);
    }, subclassProc);
    if (!setWindowSubclass(this.hwnd, callback, 1, 0)) unregister(callback);
  }

  show(bounds: VideoSurfaceBounds, overlayTop: number | null = null): void {
    const { getClientRect, setWindowPos, createRectRgn, setWindowRgn, deleteObject } = this.native;
    const rect = { left: 0, top: 0, right: 0, bottom: 0 };
    if (!getClientRect(this.parent, rect)) return;
    const { x, y, scale } = bounds;
    const left = Math.max(0, Math.round(x * scale));
    const top = Math.max(0, Math.round(y * scale));
    const right = Math.min(rect.right, Math.round((x + bounds.width) * scale));
    const bottom = Math.min(rect.bottom, Math.round((y + bounds.height) * scale));
    if (right <= left || bottom <= top) {
      this.hide();
      return;
    }
    const width = right - left;
    const height = bottom - top;
    const geometry = [left, top, right, bottom].join(',');
    if (geometry !== this.geometry) {
      if (!setWindowPos(this.hwnd, 0, left, top, width, height, SWP_NOACTIVATE | SWP_SHOWWINDOW)) return;
      this.geometry = geometry;
    }
    // Clip the native window where Chromium draws the controls, keeping mpv's viewport at full size.
    const visibleHeight = overlayTop === null ? height
      : Math.max(0, Math.min(height, Math.floor(overlayTop * bounds.scale) - top));
    const clip = visibleHeight < height ? width + ',' + visibleHeight : null;
    if (clip === this.clip) return;
    const region = clip === null ? 0 : createRectRgn(0, 0, width, visibleHeight);
    if (clip !== null && !region) return;
    if (setWindowRgn(this.hwnd, region, 1)) {
      this.clip = clip; // Windows owns the region after a successful call.
    } else if (region) {
      deleteObject(region);
    }
  }

  hide(): void {
    if (this.geometry === null) return;
    this.native.showWindow(this.hwnd, 0);
    this.geometry = null;
  }
}
