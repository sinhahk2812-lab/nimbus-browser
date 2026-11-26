#!/usr/bin/env python3
"""Real X11 keyboard and mouse input through the XTEST extension.

What arrives at the application is what a physical keyboard or mouse would
send, so application-menu accelerators are exercised the way a person
triggers them. Used by test/input.e2e.js; needs only python3 with ctypes,
libX11 and libXtst (no extra packages).

    xinput.py check                    exit 0 when XTEST input is possible
    xinput.py move:300,200 click:1     pointer to screen x,y; press and release button 1
    xinput.py key:ctrl+m               press the keys in order, release in reverse
    xinput.py down:1 up:1 sleep:200    button down / up, pause in milliseconds

Exit codes: 0 done, 2 cannot be used here (the reason is printed), 3 bad argument.
"""
import ctypes
import sys
import time

ALIAS = {'ctrl': 'Control_L', 'shift': 'Shift_L', 'alt': 'Alt_L', 'enter': 'Return', 'esc': 'Escape'}


def unavailable(reason):
    print(reason)
    sys.exit(2)


def main(args):
    try:
        x11 = ctypes.cdll.LoadLibrary('libX11.so.6')
        xtst = ctypes.cdll.LoadLibrary('libXtst.so.6')
    except OSError as err:
        unavailable('libX11/libXtst could not be loaded (%s)' % err)

    x11.XOpenDisplay.restype = ctypes.c_void_p
    x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
    x11.XStringToKeysym.restype = ctypes.c_ulong
    x11.XStringToKeysym.argtypes = [ctypes.c_char_p]
    x11.XKeysymToKeycode.restype = ctypes.c_ubyte
    x11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
    x11.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
    x11.XCloseDisplay.argtypes = [ctypes.c_void_p]
    xtst.XTestQueryExtension.argtypes = [ctypes.c_void_p] + [ctypes.POINTER(ctypes.c_int)] * 4
    xtst.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
    xtst.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
    xtst.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]

    display = x11.XOpenDisplay(None)
    if not display:
        unavailable('no X display (DISPLAY is not set or cannot be opened)')
    ints = [ctypes.c_int() for _ in range(4)]
    if not xtst.XTestQueryExtension(display, *[ctypes.byref(i) for i in ints]):
        unavailable('the X server has no XTEST extension')

    def keycode(name):
        code = x11.XKeysymToKeycode(display, x11.XStringToKeysym(ALIAS.get(name, name).encode()))
        if not code:
            print('no keycode for %r' % name)
            sys.exit(3)
        return code

    def sync(pause):
        x11.XSync(display, 0)
        time.sleep(pause)

    for arg in args:
        kind, _, value = arg.partition(':')
        if kind == 'check':
            pass
        elif kind == 'key':
            codes = [keycode(name) for name in value.split('+')]
            for code in codes:
                xtst.XTestFakeKeyEvent(display, code, 1, 0)
                sync(0.02)
            for code in reversed(codes):
                xtst.XTestFakeKeyEvent(display, code, 0, 0)
                sync(0.02)
            time.sleep(0.12)
        elif kind == 'move':
            x, y = value.split(',')
            xtst.XTestFakeMotionEvent(display, -1, int(x), int(y), 0)
            sync(0.05)
        elif kind == 'click':
            xtst.XTestFakeButtonEvent(display, int(value), 1, 0)
            sync(0.04)
            xtst.XTestFakeButtonEvent(display, int(value), 0, 0)
            sync(0.1)
        elif kind in ('down', 'up'):
            xtst.XTestFakeButtonEvent(display, int(value), 1 if kind == 'down' else 0, 0)
            sync(0.05)
        elif kind == 'sleep':
            time.sleep(int(value) / 1000.0)
        else:
            print('unknown action %r' % arg)
            sys.exit(3)
    x11.XSync(display, 0)
    x11.XCloseDisplay(display)


if __name__ == '__main__':
    main(sys.argv[1:])
