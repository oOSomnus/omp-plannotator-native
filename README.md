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

The browser approval channel needs a Plannotator provider build that carries `omp-plan-approval` (this repository's patch against `v0.29.29`). Prerequisites: omp `19.5.1` and Bun `1.4.5` (the verified versions), plus Git and curl on `PATH`. Install or update both plugins with one command:

```sh
installer=$(curl -fsSL https://raw.githubusercontent.com/oOSomnus/omp-plannotator-native/main/install.sh) && bash -c "$installer"
```

The command clones this repository, builds the patched provider in a fresh checkout, installs the pinned OpenUI skill and component reference, then links both plugins. The provider is reused until its upstream commit or patch changes, and bridge copies are cached per commit; both stay under `${XDG_DATA_HOME:-$HOME/.local/share}/omp-plannotator-native`. A failed preparation links nothing, so the previous install keeps working; if a link step fails, rerun the command.

Rerun the same command to update. When a run ends with `Installed. Restart OMP or run /restart.`, start a new omp session or run `/restart`.

The stock `@plannotator/pi-extension` keeps its own workflow: `/plannotator-plan-mode` shows the plan in the browser and Approve returns to the terminal, but a decision never reaches omp's native plan flow. Do not add it alongside this bridge, and do not run `omp plugin upgrade @plannotator/pi-extension`: that replaces the patched link with the stock npm package.

```mermaid
flowchart LR
    Run["Run the install or update command"] --> Provider["Reuse or build the patched Plannotator"]
    Provider -->|Failed| Stop["Exit; the current links stay"]
    Provider --> Prepare["Prepare the bridge and OpenUI"]
    Prepare -->|Failed| Stop
    Prepare -->|Succeeded| Link["Relink both OMP plugins"]
    Link -->|Both succeeded| Restart["Restart OMP"]
    Link -->|Failed| Retry["Keep the build; rerun the command"]
```

To remove the bridge, unlink both plugins:

```sh
omp plugin uninstall omp-plannotator-native
omp plugin uninstall @plannotator/pi-extension
```

Unlinking does not delete the completed builds or cached bridge copies under `${XDG_DATA_HOME:-$HOME/.local/share}/omp-plannotator-native`; remove that directory only after both plugins are uninstalled.

If you previously copied `index.ts` into `~/.omp/agent/extensions/` (or a profile's matching directory), disable or remove that copy before installing: two active copies review every plan twice.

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
