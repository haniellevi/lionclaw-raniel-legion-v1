Place packaged ffmpeg binaries here before building installers.

Use:

```bash
npm run prepare:runtimes -- --target current --component ffmpeg
npm run verify:runtimes:all -- --component ffmpeg
```

Expected layout:

- linux-x64/ffmpeg
- linux-arm64/ffmpeg
- darwin-x64/ffmpeg
- darwin-arm64/ffmpeg
- win32-x64/ffmpeg.exe

The app checks this location before falling back to ~/.lionclaw/bin/ffmpeg, env vars, or PATH.
