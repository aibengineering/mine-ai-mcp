# End portal diagnostics

The [December 2026 investigation](https://github.com/aibengineering/mine-ai-mcp/blob/main/docs/experiments/pumpkin-26.4/README.md) explains these console excerpts. TRACE samples the center match, player dimension and Overworld loaded check sequentially. CHECK records all nine blocks after the verdict and a forced reload.

| Server | Default | Controlled change |
|---|---|---|
| Vanilla 1.21.4 | [Direct](portal-v21.txt) | [Disable spawn retention](portal-v21-nospawn.txt) |
| Pumpkin with PumpkinVia | [Original](portal-wasm.txt) | [Hold portal chunks](portal-pinned.txt) |
| Pumpkin via ViaProxy | [Original](portal-native.txt) and [with tick markers](portal-native-ticks.txt) | [Hold with tick markers](portal-native-hold.txt) |
| Vanilla 26.4 via ViaProxy | [With tick markers](portal-v26ticks.txt) | [Hold with tick markers](portal-v26hold.txt) |

The [Pumpkin](unload-native.txt) and [vanilla](unload-v26.txt) stone controls used no client or translation. The [memory measurements](../via-memory.csv) and [movement controls](../via-trials.csv) cover the earlier vine experiments.

## Probe setup

These Windows diagnostics rely on the original layout. Copy both scripts to a parent directory alongside checkouts named `pumpkin-suite` (Mine AI cfb97e9 with patched dependencies) and `mine-labs` (294058a with dependencies). Run from `pumpkin-suite` with Bun, Java 25 for modern vanilla, a populated Mine Labs server cache and ViaProxy 3.5.1 at `../pumpkin-win/via.jar`. Use fresh run names and unused loopback ports. The script creates disposable worlds in `../portal-lab/<name>`.

```powershell
bun ../portal-trace.ts vanilla21 v21 37900 no-spawn
bun ../portal-trace.ts wasm pumpkin 37910 pin
bun ../portal-trace.ts native native26 37920 ticks
bun ../portal-trace.ts vanilla26 vanilla26 37930 ticks
bun ../portal-trace.ts native native26held 37940 ticks-pin
bun ../portal-trace.ts vanilla26 vanilla26held 37950 ticks-pin
bun ../portal-trace.ts native stone-pumpkin 37960 unload
bun ../portal-trace.ts vanilla26 stone-vanilla 37970 unload
```

Omit the final argument for original client controls on vanilla 1.21.4 or Pumpkin. The diagnostic tick preload addresses movement disconnects with vanilla 26.4.
