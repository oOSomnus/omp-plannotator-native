# omp-plannotator-native

Connects native plan approval in omp (`@oh-my-pi/pi-coding-agent`) to the Plannotator browser interface.

## Features and behavior

- `/plan` enters planning mode. The bridge opens Plannotator when the agent submits a plan through `xd://propose` or you open a native review with `/plan-review`.
- Browser **approval** hands control to the native `compact` branch and explicitly selects the `default` execution tier, even when another tier is listed first or the native slider points elsewhere.
- If the review offers no selectable `default` tier, approval is refused with a warning and the native dialog stays open; the bridge never falls back to another tier.
- Browser **rejection with feedback** hands control to the native `refine` branch.
- The native approval dialog remains available, including to writable omp Collab guests. The first accepted decision settles the native review.

## Installation / update

Install the Plannotator provider and the bridge:

```sh
omp plugin install @plannotator/pi-extension
omp plugin install github:oOSomnus/omp-plannotator-native
```

Start a new omp session or run `/restart` to load both plugins. To update them, run these commands and restart the session:

```sh
omp plugin upgrade @plannotator/pi-extension
omp plugin upgrade omp-plannotator-native
```

To remove the bridge:

```sh
omp plugin uninstall omp-plannotator-native
```

Manual fallback: copy only `index.ts` to `$HOME/.omp/agent/extensions/omp-plannotator-native/index.ts` (or the matching `~/.omp/profiles/<name>/agent` directory). A manual copy is independent of this repository and is not updated by `omp plugin upgrade`. Use one installation method at a time: when migrating from a manual copy, remove or disable the old extension entry before enabling the plugin, or the same plan is reviewed twice.

## Version baseline

- omp `19.5.1` (verified runtime and pinned development dependency)
- `@plannotator/pi-extension@0.29.29` (verified plan review provider)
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

- The native approval dialog remains in place. Startup failures, plan file changes, and late approvals from old reviews do not trigger automatic execution.
- Submit plan changes through browser feedback and resubmit for review. The bridge checks the on-disk plan before approving, while edits in the native dialog may still be in memory.
- Closing the browser does not automatically close the native review.
- omp determines whether `compact` succeeds; small sessions may return `Nothing to compact (session too small)`. The bridge receiving approval does not mean compaction succeeded.
