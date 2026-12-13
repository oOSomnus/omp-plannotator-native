# omp-plannotator-native

Connects native plan approval in omp (`@oh-my-pi/pi-coding-agent`) to the Plannotator browser interface.

## Features and behavior

- `/plan` enters planning mode. The bridge opens Plannotator when the agent submits a plan through `xd://propose` or you open a native review with `/plan-review`.
- The review page shows omp's own execution rows (`execute` / `compact` / `keep`) and, when the review has more than one, its model roles. The pick travels to omp through the request's callback: the page shows **Approved** only after omp accepted the decision. A refused pick (a role that cannot hold the context, a stale tab, a decision already in flight) keeps the review and its notes, and says why.
- A review whose plan names `openui` fences draws them with the official OpenUI component library above the source. It renders inside a sandboxed frame with no network, no same-origin access and no way back into the review; an unrenderable program keeps its source and the rest of the plan. Which views a plan uses is the planning model's call.
- While plan mode is active, a planning prompt also asks the model for a reader-first plan: a TL;DR, the reasons above the detail (pyramid principle), interfaces/modules/invariants, and one editing pass for AI-sounding prose.
- Browser **rejection with feedback** hands control to the native `refine` branch.
- The native approval dialog remains available, including to writable omp Collab guests. The first accepted decision settles the native review.

## Installation / update

The browser approval channel needs a Plannotator provider build that carries `omp-plan-approval` (this repository's patch against `v0.29.29`); the stock `@plannotator/pi-extension` only reviews plans and would fall back to the native dialog after the 5-second timeout.

1. Build the patched provider. Run this from the root of this repository and keep `PROVIDER` pointing at the checkout root the later commands use (not at `apps/pi-extension`):

```sh
export PROVIDER="$HOME/src/plannotator-provider"
git clone https://github.com/backnotprop/plannotator.git "$PROVIDER"
git -C "$PROVIDER" checkout 0cc668eb
git -C "$PROVIDER" apply "$PWD/patches/plannotator-v0.29.29-omp-plan-review.patch"
(cd "$PROVIDER" && bun install --frozen-lockfile && bun run build:viewer-pin && NODE_ENV=production bun run build:pi)
```

2. Still in this repository, install the OpenUI skill and link both plugins:

```sh
bun run install:openui-skill "$PROVIDER"
omp plugin link "$PROVIDER/apps/pi-extension"
omp plugin link "$PWD"
```

`install:openui-skill` downloads the official OpenUI skill at its pinned revision into `skills/openui` and copies the build's component reference to `.openui-standard-library.json`; both are git-ignored and only needed for the preview.

Without the patched provider, do not add this bridge: native `/plan-review` opens no page, and the request ends in the 5-second provider warning. The stock extension keeps its own workflow, where `/plannotator-plan-mode` shows the plan in the browser and Approve returns to the terminal:

```sh
omp plugin install @plannotator/pi-extension
```

Start a new omp session or run `/restart` to load both plugins.

Both plugins run from linked checkouts, so update them from those checkouts and rebuild the provider; there is nothing to upgrade from a registry:

From the bridge checkout, run `git pull --ff-only`. If the provider patch or its base changed, build it in a fresh checkout: set `PROVIDER` to a new, unused absolute path, then run the clone, checkout, patch, and build commands in step 1, skipping its example `export PROVIDER=…` line. Leave the old checkout in place: `git restore .` does not remove the untracked files added by the previous patch.

After the new build succeeds, refresh the OpenUI reference and repoint the provider link:

```sh
bun run install:openui-skill "$PROVIDER" &&
  omp plugin link "$PROVIDER/apps/pi-extension"
```

Restart omp afterwards. Re-link the bridge only if its own checkout moved. Do not run `omp plugin upgrade @plannotator/pi-extension` for this install: it replaces the patched link with the stock npm package.

If the clone, patch or build fails, don't run the refresh or relink commands. If refreshing the reference fails, the shell chain stops before relinking. Do not clean, reset, remove, or move the old provider checkout.

```mermaid
flowchart LR
    Build["Patch and build in a fresh checkout"] -->|Succeeded| Refresh["Refresh the browser component reference"]
    Build -->|Failed| Stop["Stop before relinking"]
    Refresh -->|Succeeded| Link["Repoint the provider link"]
    Refresh -->|Failed| Stop
```

To remove the bridge:

```sh
omp plugin uninstall omp-plannotator-native
```

Manual fallback: copy only `index.ts` to `$HOME/.omp/agent/extensions/omp-plannotator-native/index.ts` (or the matching `~/.omp/profiles/<name>/agent` directory). A manual copy is independent of this repository and is not updated by `omp plugin upgrade`. Use one installation method at a time: when migrating from a manual copy, remove or disable the old extension entry before enabling the plugin, or the same plan is reviewed twice.

## Version baseline

- omp `19.5.1` (verified runtime and pinned development dependency)
- Plannotator `v0.29.29` (`0cc668eb`) as the provider this patch applies to (`0.29.29-omp.1` when built)
- OpenUI `@openuidev/react-lang@1.3.0`, `@openuidev/react-ui@0.20.3` for the preview frame
- Bun `1.4.5` for development and testing

## Development

From the project root:

```sh
bun install
bun run test
```

Tests import the plugin through `./index` and resolve the omp package from the project's local dependencies.

## Usage

1. Start a new omp session to load the extension. Use the native `/plan`, not `/plannotator-plan-mode`.
2. Do not register a second bridge entry point with the same functionality, or plans will be reviewed twice.

## Boundaries and limitations

- The native approval dialog remains in place. Startup failures, plan file changes, and late decisions from old reviews do not trigger automatic execution.
- Submit plan changes through browser feedback and resubmit for review. The bridge re-reads the plan file and refuses a mismatch before asking omp to accept, while edits in the native dialog may still be in memory. omp then finalizes the approval from its own read after the choice, and its `resolvePlanReview` callback accepts only the choice and role (omp `19.5.1`), so a write landing between those two reads cannot be observed by the bridge; only an omp core change that finalizes the reviewed bytes can close that window.
- Closing the browser does not automatically close the native review.
- omp determines whether `compact` succeeds; small sessions may return `Nothing to compact (session too small)`. omp accepting the decision does not mean compaction finished.
- `execute` starts from the plan alone, so an approval that also carries notes is refused for it; use `compact`/`keep` for notes, or request changes.
