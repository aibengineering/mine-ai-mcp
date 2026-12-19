# Pumpkin as a Scenario Lab server

**19 December 2026 · Parked.** Keep vanilla 1.21.4 as the reference server. Revisit Pumpkin when we can run the suite on the same modern Minecraft release in vanilla. The memory savings justify a second look. The current comparison changes the server implementation, game version and protocol translation together.

## What we tested

We ran 153 cases on Windows with the same Java Edition 1.21.4 bot, fixture definitions and time limits. Each case had a fresh world. One run used vanilla 1.21.4 on Java 21 with eight workers. The other used Pumpkin `0.3.0+26.4-26.70` with ten workers and the in-process PumpkinVia `v0.1.0-beta.1` WebAssembly plugin to translate the bot protocol. Only the End portal follow-up included vanilla 26.4.

| Suite | Both passed | Vanilla alone passed | Pumpkin alone passed | Neither passed |
|---|---:|---:|---:|---:|
| Standard (134) | 93 | 39 | 0 | 2 |
| Known failing (19) | 1 | 4 | 0 | 14 |
| All (153) | 94 | 43 | 0 | 16 |

[All 153 paired outcomes and repeat checks](scenarios.csv) include 20 slow cases and count expanded starting positions separately. A miss includes a failure, timeout or error. The baseline includes setup retries for 17 Pumpkin cases and one vanilla stronghold case. Later gameplay repeats are listed separately and do not replace the scores.

Vanilla passed **132/134** standard cases and Pumpkin **93/134**. Of the 39 differences, 27 missed again on Pumpkin, three passed on repeat and nine slow cases had one scored attempt. Both servers missed `combat/end-crystals-staircase` and `hunt/basalt-magma-cream`. All 16 standard vine cases passed on both. The full comparison identifies 43 differences across both suites. We isolated one below. The other 42 still need attribution.

## Why the End portal scored 0/9

In `portal/end-portal-course`, the bot filled the sockets, observed nine portal blocks, crossed and walked in the End. Mine Labs had released the setup chunks before measuring the final goals. When it checked the portal in the Overworld, those chunks could already be unloaded.

| Server | Default | Controlled change |
|---|---|---|
| Vanilla 1.21.4 | Pass | Setting `spawnChunkRadius` from 2 to 0 reproduced 0/9 |
| Vanilla 26.4 | 0/9 | Holding the four portal chunks restored 9/9 and a pass |
| Pumpkin 26.4 | 0/9 | Holding the same chunks restored 9/9 and a pass |

In all five failed diagnostic trials, reloading the chunks **after** the verdict revealed nine intact blocks. The four held chunks span `forceload add -1 -1 1 1`. The original PumpkinVia setup and Pumpkin with the plugin disabled both reproduced the failure. For the matched 26.4 controls, both servers used ViaProxy 3.5.1 and the same diagnostic client tick markers. Without the markers, vanilla 26.4 disconnected the bot during movement. [Nine trial traces and probe scripts](https://github.com/aibengineering/mine-ai-mcp/tree/3b6ab6405bc1d2d633e8310f0f3ed1306b6ab974/spike/portal) preserve the controls.

**A separate Pumpkin discrepancy** appeared in a server-only test. We placed stone at `512 -59 512`, released the chunk and confirmed it unloaded. Vanilla 26.4 returned “That position is not loaded” for both stone and air queries. Pumpkin rejected stone and passed `execute if block 512 -59 512 minecraft:air`. Both returned stone after reloading. This could give air goals false passes. The portal false failure occurred on both 26.4 servers.

## Memory benefit

We sampled private resident memory (USS) of the server and any translator during a five-course vine batch at view and simulation distances of eight. The bot and test runner were excluded. These are active sample medians from one local batch per configuration. Sampling can miss short trials.

| Configuration | Active samples | Median MiB |
|---|---:|---:|
| Vanilla 1.21.4 | 54 | 761.2 |
| Pumpkin with separate Java ViaProxy | 55 | 660.2 |
| Pumpkin with embedded PumpkinVia | 56 | 178.2 |

The embedded configuration saved **583 MiB (77%)** against vanilla in this sample. The separate proxy saved 101 MiB (13%). [Memory measurements](https://github.com/aibengineering/mine-ai-mcp/blob/3b6ab6405bc1d2d633e8310f0f3ed1306b6ab974/spike/via-memory.csv) and [nine vine controls](https://github.com/aibengineering/mine-ai-mcp/blob/3b6ab6405bc1d2d633e8310f0f3ed1306b6ab974/spike/via-trials.csv) cover a small workload. Full-suite memory, throughput and tick time remain unmeasured.

## When to revisit

1. Establish a stable vanilla baseline on the release Pumpkin targets. Verify movement packets, setup commands and dimension transitions with a compatible bot.
2. Keep final block-goal chunks available through observation, release owned tickets afterward and report unavailable evidence separately. Cover the portal and unloaded-stone cases.
3. Compare the same game version, client path, fixtures, worker count and seeds. Repeat discrepancies before assigning causes. Include combat, water, crafting and travel in the next memory sample.

## Archived work

- [Mine AI MCP archive](https://github.com/aibengineering/mine-ai-mcp/tree/archive/revisit-pumpkin-26.4) preserves the original spike, patched dependency, suite commands and diagnostics. The suite work at `cfb97e9` builds on the vine fixtures at `907c405`. The catalogue includes those cases even where main differs.
- [Mine Labs archive](https://github.com/aibengineering/mine-labs/tree/archive/revisit-pumpkin-26.4) preserves the selectable server backend at `294058a`. Main continues to use vanilla.

Use these branches as references when restarting the experiment. Reapply the relevant changes to the then-current code so the archived vine changes and experimental default stay isolated.
