# Windows desktop icon

The original `public/icon.ico` was malformed for normal Windows desktop usage:
it had one 256x256 4-bit (16-color) DIB whose entire transparency AND mask
was set. This caused an empty/black-looking desktop shortcut despite the
correct teal phone/monitor artwork in `public/logo.png`.

The Windows app continues to use `public/icon.ico` in the existing
`build.win.icon` setting and the Electron `BrowserWindow` icon.

## Regenerating

Use Python 3.12 and Pillow 11.3.0:

```sh
python -m pip install Pillow==11.3.0
python scripts/generate_windows_icon.py --source public/logo.png --dest public/icon.ico
```

The generator crops transparent padding without squashing the artwork,
produces 7 RGBA 32-bit frames (16, 24, 32, 48, 64, 128, 256 px),
and validates each frame's transparency and visible turquoise pixels.

The Windows CI always regenerates and verifies `public/icon.ico` before
building Electron/NSIS, so a stale icon cannot be embedded again.

The fix changes only Windows icon assets and build steps. It does not
modify Android screen capture, H.264, audio, WebSocket, frame pacing,
or iPhone AirPlay. The benchmarked Android 1.2.2 playback path remains
untouched. Windows Explorer may require the old desktop shortcut to be
recreated or the icon cache refreshed after installing the updated build.
