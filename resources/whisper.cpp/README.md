Place packaged whisper.cpp runtimes here before building installers.

Use:

```bash
npm run prepare:runtimes -- --target current --component whisper
npm run verify:runtimes:all -- --component whisper
```

Expected layout:

- linux-x64/whisper-cli
- linux-arm64/whisper-cli
- darwin-x64/whisper-cli
- darwin-arm64/whisper-cli
- win32-x64/whisper-cli.exe

The app copies the matching folder into ~/.lionclaw/bin/whisper.cpp on first use.
