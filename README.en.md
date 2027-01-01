# dsh-better-debug

A **stuck-loop detector** for coding agents on DeepSeek Harness / Cordis. It subscribes to agent events, detects unproductive iteration from reproducible behavioral evidence, and appends one observation and recovery hint as a user message before the next model request.

![Dashboard](https://raw.githubusercontent.com/Leonlee114514/dsh-better-debug/HEAD/docs/screenshot-overview.png)

- **No LLM calls.** Verdicts use event counts, path matching, and string normalization.
- **No loop hooks.** It only appends a user message; it never rejects or intercepts a tool call.
- **Behavior over self-report.** Signals read tool events and file-byte changes. The optional dashboard 8-gram “citation” readout is descriptive, never a verdict input, and stays local.
- **Observations, not diagnoses.** A hint states countable facts, at most two recovery actions, and a release condition. Missing a signal is preferable to interrupting healthy iteration.

## Install

Requires Node.js ≥ 20 and a DSH build with bundle support.

**Compatibility:** primarily tested on **DSH 0.4.0-rc.2** (the 0.4.0 line); `engines.dsh` declares `>=0.2.1-rc.5 <0.5.0`. Hosts from 0.5.0 onward need re-verification before widening the upper bound.

**Desktop:** Settings → bundled plugins → Discover → search `dsh-better-debug` → Install → restart. The `desktop` profile is owned by Electron; use the app UI, not the CLI.

**Other profiles** (web / headless / …):

```bash
dsh plugin --profile web add dsh-better-debug
# Local test from a packed tarball:
npm run verify && npm pack
dsh plugin --profile web add ./dsh-better-debug-*.tgz
```

Restart DSH afterward. The package ships its own `cordis.patch.yml`; do not mount the same id a second time or hints and logs will duplicate. A successful load writes an `apply …` log line. No `apply` line means the plugin is not running.

## Signals

| Layer | Signal | Observed behavior | Default |
| --- | --- | --- | --- |
| Tactical | **A** blind edits (concentrated) | Repeated edits to the same place without an effective validation | 4 |
| Tactical | **B** repeated error | An error episode with the same tool / target / fingerprint repeats | 2nd episode |
| Tactical | **C** unchecked writes (spread) | Unverified writes since the last measurement, spread over multiple files | 4 writes |
| Strategy | **F** error family · experimental | Multiple distinct fingerprints and enough total failures for one target | 3 kinds / 4 hits |
| Strategy | **O** verification oscillation · experimental | A previously failed item recurs after a green result, with writes between flips | 3rd flip |
| Strategy | **P** patch chain · experimental | Repeated “fail → edit → still fail” without shrinking the failure surface | 3 rounds |
| Meta | **M** stuck at one layer | Repeated “edit → still failing, failure surface not shrinking” on one measurement loop | 3 rounds |

A and C are two phrasings of one detector (**concentrated** / **spread**) and share a single budget: one batch of edits is reported once, and when both qualify only the concentrated phrasing fires (it names the file). Only a successful validation or a search re-arms them.

Ordinary hints share a per-turn budget (default 3) and do not repeat for the same situation. M reads the behaviour trace itself (k rounds without progress on one loop); it does not use the ordinary budget and fires at most once per turn. M defaults to `metaGate: 'shadow'`, which only records reach points; flip it to `'inject'` to actually deliver. F / O / P are experimental; raise their thresholds or disable them if noisy.

## What counts as validation

A zero exit code alone is not proof. The plugin tracks `obtains` (produced a new fact) separately from `verifies` (can establish that the change is correct). Only an unshadowed, full-suite success counts as a high-confidence green.

- **Default argv semantics.** Explicit full commands such as `npm test`, `pytest -q`, `go test ./...`, `eslint .`, or `tsc --noEmit` can verify. Filtered subsets or explicit single-file runs only *obtain* a fact and are classified medium.
- Unknown or ambiguous options are handled conservatively as `obtains` (medium); the plugin does not guess. `--help`, `--version`, and other print-only invocations are not measurements.
- Write modes (`--fix`, `--watch`, update snapshots, …) veto a verification claim. Pipes, `|| true`, or a fallback after `;` can mask the exit code and are downgraded.
- Probe scripts (`node probe.mjs`, `python _probe.py`) and Python stdin scripts are `obtains` (medium), not trusted greens. A `run_code` root call is never a measurement; each actual PTC subcall is judged by its own tool name and arguments.
- Custom `measureCommands` keeps the explicit-regex compatibility path. Full rules, examples, and remaining limits are in [CHANGELOG.md](./CHANGELOG.md).

For writes, L1 observes workspace bytes: direct editor calls, shell redirection, and batch scripts all count when bytes change. Content fingerprints persist across scans, so a tracked file rewritten to the same size with a restored mtime is still detected after it cools down.

## Configuration

Add `config:` under the `better-debug` entry in your profile’s `cordis.patch.yml`. Omitted keys use defaults; numbers are rounded and clamped, and invalid regexes fall back with a warning. `enabled: false` disables all listeners.

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch |
| `repeatEditThreshold` | `4` | A: blind edits on one place before firing (2–20) |
| `repeatErrorThreshold` | `2` | B: repeated failures of one episode (2–20) |
| `noVerifyWrites` | `4` | A/C spread face: unverified writes since the last measurement before firing (1–20) |
| `repeatFamilyThreshold` / `familyMinFingerprints` | `4` / `3` | F: total failures / distinct fingerprints |
| `oscillationThreshold` | `3` | O: green↔red flips before firing (2–10) |
| `patchChainThreshold` | `3` | P: consecutive non-shrinking failures (2–10) |
| `metaNoProgressRounds` / `metaGate` | `3` / `shadow` | M: rounds without progress before firing / `off`·`shadow`·`inject` |
| `maxInjectsPerTurn` | `3` | Ordinary hint budget per turn (1–10; M excluded) |
| `changedWindow` | `6` | Steps observed for redirection after a hint (1–30) |
| `decayEditsOnVerify` / `doneOnPresent` | `true` / `true` | Clear blind edits on validation / sleep after `present` |
| `measureCommands` / `measureIntent` / `measureScripts` | `""` | Override command / intent / probe-script regexes |
| `excludePaths` | `""` | Extra paths excluded from blind edits (unioned with built-ins) |
| `watchWorkspace` | `true` | Enable workspace fingerprint observation |
| `watchMaxFiles` / `watchMaxDepth` | `20000` / `12` | Scan file and depth limits |
| `watchBudgetMs` / `watchSlowStrikes` | `800` / `3` | Per-scan time budget / consecutive overruns before degrading |
| `logFile` | `$DSH_HOME/logs/better-debug.log` | `""` or `false` disables disk logs; `~/` expands to home |
| `logMaxBytes` / `logKeep` | `2097152` / `2` | Per-file cap / retained history copies |
| `panel` | `true` | Read-only dashboard route |
| `trialShadowPercent` / `trialSalt` | `0` / built-in | Optional exploratory session split; off by default and **not a causal trial** |

With `trialShadowPercent > 0`, each session is hashed once at its first candidate hint into treatment or a fully silent shadow arm. This produces a descriptive report only; it cannot establish that hints help. Metrics and limits: [docs/randomized-trial.md](./docs/randomized-trial.md).

## Logs and dashboard

- Logs are the post-hoc audit surface. Besides `apply`, look for `inject`, `measure`, `change`, `outcome`, `watch-degraded`, and `self`; they are plain greppable lines.
- **Settings → better-debug** is a read-only dashboard refreshed every 5 seconds. “Reset counters” is the only write, appends a `reset` line, and deletes no history.
- “Citation” is only textual overlap with injected text. First action and redirection rates are behavioral descriptions, not causal evidence.
- Offline exploratory report: `npm run trial-report -- [log path] [--horizon N] [--json]`.

## Optional local semantic add-on (off by default)

The main package stays pure mechanical logic with zero model dependencies and no external LLM calls. An optional, separately installed add-on (`dsh-better-debug-semantic`, `packages/semantic/` in this repo, **not bundled or pulled in by the main package**) runs a local bi-encoder sentence-embedding model in a single-threaded WASM worker (local inference, zero API cost, no text sent anywhere).

**There is one single global switch: `semanticEnabled` (boolean, default `false`)** — and the add-on runs **read-only observation only** (it never changes whether any gate fires):

- `false` (default): never loads the model, never spawns an inference worker, uses no model memory (~340–445 MB RSS saved), does not read `reasoning` for gates — pure mechanical path.
- `true`: loads the encoder in a background worker for read-only observation only:
  - **Direction tri-state for M**: computes `stay` / `shift` / `unknown` against a causal rolling reference of the preceding up to 3 whole-sentence plan snippets (no self-inclusion, no hard mid-word cuts) and records `sem=` on `meta-shadow-v2` lines. **M itself is 100% governed by the mechanical criteria; `shift` never suspends M** (it lacked positive precision evidence at real M candidate points).
  - **Semantic citation readout**: asynchronously appends a separate `cite-sem` line alongside the untouched `cite` line (injection side encodes pure observation bullet lines to avoid 128-token truncation). Dashboard aggregation skips auxiliary lines.

Install the standalone npm add-on `dsh-better-debug-semantic` (never pulled in by the main package):

```bash
npx --yes -p dsh-better-debug-semantic dsh-semantic-install
```

This installs the runtime and SHA-256-verified model into `<DSH_HOME>/better-debug-semantic/` (ModelScope / hf-mirror mirror fallback, plus `--from-dir` offline install). Then enable observation in either way:

1. **Panel toggle (default OFF, recommended for experiments)**: the top-right of the `better-debug` dashboard has a `语义观测：关` (semantic observation: off) button — **off by default**. Click to start the worker at runtime; click again to dispose the worker and release model memory immediately. It changes runtime state only (never writes config); reloading the host returns to the config default (`false`). If the add-on is not installed it shows a hint and keeps working mechanically.
2. **Config switch**: set `semanticEnabled: true` and reload the host (optional `semanticDir` for a custom add-on location; set `false` and reload to free model memory).

Whether M itself speaks is still governed by `metaGate` (default `shadow`). Missing add-on, timeout, or crash silently falls back to pure mechanical logic. **Semantic signals never clear verification or ledger state**. Full contract: [docs/semantic-addon-design.md](./docs/semantic-addon-design.md).

## Limits

Calibrated for coding/debugging; task type is not classified, and tasks without a runnable validation loop are poor fits. The command whitelist is a static heuristic: it does not read inside `package.json` scripts, runner configs, or arbitrary shell expansion. File-byte changes prove that a file changed, not who changed it: model edits, formatters, `git checkout`, and a user saving in an IDE look alike. Experimental signals are advisory. See [KNOWN-ISSUES.md](./KNOWN-ISSUES.md) for unresolved issues and measured limits.

## Development

```bash
npm run verify        # syntax, dead-code, pack contract, all tests, and probes
npm run test:unit     # sim / trial / execution / watch / panel / client / pack-check / judge-health
node test/trial.mjs   # run any test file directly
npm run panel-audit   # verify dashboard bucket sums and ratios
```

The bundled `assets/stuck-gate/SKILL.md` carries the prompt-level five-step method (feedback loop, search, minimize, falsifiable hypothesis, switch layers). Override it at `~/.dsh/skills/stuck-gate/SKILL.md` if desired.

Design draws on over-commitment, the Einstellung effect, intention reconsideration, and metacognitive monitoring. The literature explains which behaviors are worth observing; thresholds come from event statistics. More detail: [CHANGELOG.md](./CHANGELOG.md), [KNOWN-ISSUES.md](./KNOWN-ISSUES.md), and `docs/`.

## License

[MIT](./LICENSE)
