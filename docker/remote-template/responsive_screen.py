"""Read the size of this process's explicitly configured X display."""
import ctypes
def screen_size():
    x=ctypes.CDLL('libX11.so.6')
    x.XOpenDisplay.argtypes=[ctypes.c_char_p];x.XOpenDisplay.restype=ctypes.c_void_p
    x.XDefaultScreen.argtypes=[ctypes.c_void_p];x.XDefaultScreen.restype=ctypes.c_int
    x.XDisplayWidth.argtypes=[ctypes.c_void_p,ctypes.c_int];x.XDisplayWidth.restype=ctypes.c_int
    x.XDisplayHeight.argtypes=[ctypes.c_void_p,ctypes.c_int];x.XDisplayHeight.restype=ctypes.c_int
    x.XCloseDisplay.argtypes=[ctypes.c_void_p]
    d=x.XOpenDisplay(None)
    if not d:raise RuntimeError('试用画布尚未就绪')
    try:
        i=x.XDefaultScreen(d)
        return x.XDisplayWidth(d,i),x.XDisplayHeight(d,i)
    finally:x.XCloseDisplay(d)

def screen_capacity():
    x=ctypes.CDLL('libX11.so.6');r=ctypes.CDLL('libXrandr.so.2')
    x.XOpenDisplay.argtypes=[ctypes.c_char_p];x.XOpenDisplay.restype=ctypes.c_void_p
    x.XDefaultRootWindow.argtypes=[ctypes.c_void_p];x.XDefaultRootWindow.restype=ctypes.c_ulong
    x.XCloseDisplay.argtypes=[ctypes.c_void_p]
    p=ctypes.POINTER(ctypes.c_int)
    r.XRRGetScreenSizeRange.argtypes=[ctypes.c_void_p,ctypes.c_ulong,p,p,p,p];r.XRRGetScreenSizeRange.restype=ctypes.c_int
    d=x.XOpenDisplay(None)
    if not d:raise RuntimeError('试用画布尚未就绪')
    try:
        values=[ctypes.c_int() for _ in range(4)]
        if not r.XRRGetScreenSizeRange(d,x.XDefaultRootWindow(d),*[ctypes.byref(v) for v in values]):return screen_size()
        return values[2].value,values[3].value
    finally:x.XCloseDisplay(d)
