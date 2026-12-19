# Pumpkin compatibility spike

These files belong in a disposable clone at Mine AI 907c405. Keep the experimental server outside your checkout and away from existing worlds. Nothing in the production client or Mine Labs is patched.

## What happened on 19 December 2026

Both servers passed eight positive fixtures. Both failed the known-failing Forward-only jump as expected. The two runs used the same Windows PC, the same 1.21.4 Mineflayer client, the same YAML, and Mine Labs' own trial runner and goal evaluator. [Per-case measurements](results.csv) cover one paired observation per fixture, in two batches of five and four.

| Observation | Vanilla 1.21.4 | Pumpkin 0.3.0 with ViaProxy |
|---|---:|---:|
| One-block pad, bot physics ticks | 10 | 10 |
| Three-block pad, bot physics ticks | 14 | 14 |
| Side exit, bot physics ticks | 13 | 13 |
| Water release, bot physics ticks | 31 | 31 |
| First contact with Jump, x | 3.720 | 3.720 |
| Sum of active trial time | 23.286 s | 23.917 s |
| Sum of reported elapsed time | 65.824 s | 81.058 s |

The first four measurements count the ticks between the bot's drop start and completion events. Mineflayer simulates movement client-side. The adapter independently read the server's position, health, death count and block predicates for the relevant goals. Compare the [vanilla observations](evidence/vanilla-windows.txt) and [Pumpkin observations](evidence/pumpkin-windows.txt).

The time totals include the negative control. Active time runs from the trial start signal to goal settlement. Elapsed time includes preparation, with vanilla server startup in the first trial of each batch and Pumpkin and ViaProxy already running. The jobs sometimes overlapped. The server versions, world generation, protocol translation and command transport also differ. This measures compatibility and gives a rough indication of test turnaround. It cannot establish MSPT, RAM savings, throughput or full vanilla parity.

The lab independently passed the [five vanilla controls](evidence/control.txt). Pumpkin [refused the direct login](evidence/login.txt) and accepted the translated login. A console-only transport then hit the [unsupported execute store command](evidence/setup.txt) before movement. The adapter reads Pos and compares Euclidean distance to the fixture radius because the nested selector produced no console response. It uses the modern game rule names. The tick command for spectators had no human spectator to control. The lab's busy build queue prompted the Windows comparison.

## Carryover between trials

The first two batches used default player saving. After the missed jump, restarting the server in the same world and running the short pad again [produced a failure](evidence/reuse.txt). The bot already had 15 HP on its first movement tick and finished at 13 HP. This extra run is excluded from the paired timing totals. The catch pool and the next case's lava overlap. Loading saved player state there before the setup teleport is a plausible explanation. The precise damage source was not instrumented.

The checked-in settings disable player saves. Use a new directory with no pre-existing player files. Turning off future saves alone cannot establish that an existing player file will be ignored.

With this configuration, [a second Pumpkin run](evidence/reset.txt) placed the missed jump first and passed all eight positive cases, including the short pad immediately afterwards. I also [repeated the miss and restarted the server](evidence/restart.txt) before the short pad. Its first movement tick showed 20 HP and all six goals passed. These repeats are separate from the paired results.

Keep vanilla as the reference. The next experiment would be repeated, sequential warm trials with an identical fixture order, separating login, setup and movement time and measuring the proxy independently.

## Reproduce the Windows batches

Use an empty directory containing the isolated checkout named `repo` with its dependencies installed. Copy `repo/spike/pumpkin.toml` and `repo/spike/windows-run.mjs` into this directory. Add the official x64 Windows Pumpkin binary as `pumpkin.exe` and ViaProxy as `via.jar`. Verify both with Get-FileHash before running. The Windows server SHA-256 was `ad006e79c42ce080fab60cf88704b7a740981d85ad6c57e56ba91a7e26d022d2`. The proxy hash is below. Node, Bun and Java 21 must be available on PATH.

```powershell
node windows-run.mjs pad-short pad-three unsafe-drop tip-exits input-boost
Copy-Item trial.log first-five.log
node windows-run.mjs ledge-exit water-release side-lava input-coast
Copy-Item trial.log extra-four.log
Set-Location repo
$env:MINE_AI_TRACE_MOVEMENT='1'
$cases = 'pad-short','pad-three','unsafe-drop','tip-exits','input-boost' | ForEach-Object {"tests/minecraft/scenarios/pathfinder/vine-$_.yaml"}
bun --bun node_modules/mine-labs/bin/mine-labs.mjs run @cases --port 35575 --repeat 1
$cases = 'ledge-exit','water-release','side-lava' | ForEach-Object {"tests/minecraft/scenarios/pathfinder/vine-$_.yaml"}
$cases += 'tests/minecraft/known-failing/pathfinder/vine-input-coast.yaml'
bun --bun node_modules/mine-labs/bin/mine-labs.mjs run @cases --port 35575 --repeat 1
```

## Reproduce on Linux

Start with an empty working directory containing the isolated checkout named `repo`. Use the checkout’s pinned packages, including mine-labs ca5868a. In the parent directory put the official [Pumpkin 0.3.0 Linux x64 binary](https://github.com/Pumpkin-MC/Pumpkin/releases/tag/0.3.0%2B26.4-26.70) as `pumpkin` and [ViaProxy 3.5.1](https://github.com/ViaVersion/ViaProxy/releases/tag/v3.5.1) as `via.jar`. These are the release hashes used for the spike.

```sh
echo '2faa9a85fe88d8d11769e2d9fd470ca16a649e9d96ca4efbc4be7f8ca9751739  pumpkin' | sha256sum -c -
echo 'd2e5a69bea90e3b5d9e1c8be182070f9af22b008d1ba2ddae998bd3961be660c  via.jar' | sha256sum -c -
chmod 700 pumpkin
cp repo/spike/pumpkin.toml repo/spike/pumpkin-start.sh .
cp repo/spike/pumpkin-trial.ts repo/spike/probe.cjs repo/
```

Run `bash pumpkin-start.sh` in one terminal and the following command in another. Both game listeners are loopback only. The console adapter uses a local FIFO and the log in the parent directory. Use one trial process at a time and avoid other console commands during a trial.

```sh
java -XX:ActiveProcessorCount=2 -Xmx540m -jar via.jar cli --bind-address 127.0.0.1:35567 --backend-address 127.0.0.1:35565
```

On the lab, use `homelab-build` for the following test commands. Run the vanilla control with Java 21 and the cached vanilla server. The control uses Mine Labs' standard Java server lifecycle. The probe uses the same 1.21.4 login on both endpoints. Strict mode substitutes the console for RCON only. Bridge mode also translates game rules, setup responses and server observations.

```bash
cd repo
export MINE_AI_TRACE_MOVEMENT=1
homelab-build bun --bun node_modules/mine-labs/bin/mine-labs.mjs run tests/minecraft/scenarios/pathfinder/vine-{pad-short,pad-three,unsafe-drop,tip-exits,input-boost}.yaml --port 35575 --repeat 1
homelab-build bun probe.cjs
homelab-build bun pumpkin-trial.ts strict pad-short
homelab-build bun pumpkin-trial.ts bridge pad-short pad-three unsafe-drop tip-exits input-boost
```

Use the RESULT lines for outcomes. Errors during arrangement or observation do not establish whether navigation worked. The adapter targets these single-player overworld fixtures and English console output only. It does not provision a vanilla superflat world, manage arbitrary datapacks or provide a general server backend. The fixtures clear and rebuild their own arenas. Restart with a fresh disposable world for independent trials. From the parent directory, send `printf 'stop\n' >input` while the Pumpkin server is running, and stop the proxy when done.
