# PeakTrace visual guides

Created: 2026-11-19
Updated: 2026-12-11

Open **[index.html](index.html)** in a browser. No installation, compilation, network connection, or server is needed. Keep the `assets/` directory beside the HTML files. The complete folder can be copied elsewhere.

## Run the visual docs

With Node.js and npm installed, run these commands from the repository root. No `npm install` or build step is required:

```sh
cd docs/visual
npm start
```

Open <http://localhost:4173> in your browser. Keep the terminal running while you read; press **Ctrl+C** in that terminal to stop the server.

If you are already inside `docs/visual`, run only `npm start`. Set `PORT=4174 npm start` to choose another port. The server binds to loopback, serves only this folder, and blocks private tooling directories.

## Publish to GitHub Pages

The **Sync visual docs** workflow runs when changes to this directory reach `master`. It checks the exported site and commits changed files to `vladneyo/peaktrace-docs` on `main`. That push triggers GitHub Pages in the public repo. The workflow owns its `/docs` directory and preserves the Pages `CNAME` file. The export includes the rendered guides, the full Markdown references, the browser assets and license, and this README.

For initial setup, create the public repo with a `main` branch. Add a dedicated SSH deploy key with write access there and save its private half as the Actions secret `PEAKTRACE_DOCS_DEPLOY_KEY` in `vladneyo/peaktrace`. Run **Sync visual docs** from `master` to populate `/docs`, then select **Settings → Pages → Deploy from a branch → main → /docs** in the public repo. Subsequent commits deploy automatically.

## What is included

The home page expands the provider → analyzer → data bus → renderer path from [the DSP README](../../dsp/README.md). It shows the window/delta split, the always-on Pitch handoff, all nine feature lanes, and the publish/consume/report cycle. Its complete, searchable DSP source is bundled locally. Nine linked guides cover audio/render cadence, spectrum, spectrogram, oscilloscope pitch sync, Low-End Coherence, true peak, wgpu rendering, optimization patterns, and performance evidence.

| Try the visual guide | Read the matching DSP guide |
| --- | --- |
| [Find 440 Hz between FFT bins](spectrum.html) | [Spectrum](assets/spectrum.source.md) |
| [Advance a waterfall column through the ring](spectrogram.html) | [Spectrogram](assets/spectrogram.source.md) |
| [Fit a 20 Hz cycle inside the raw window](pitch-sync.html) | [Oscilloscope pitch sync](assets/pitch-sync.source.md) |
| [Compare two levels at the same stereo phase](low-end-coherence.html) | [Low-End Coherence](assets/low-end-coherence.source.md) |
| [Move a crest between source samples](true-peak.html) | [True-peak metering](assets/true-peak.source.md) |

Start with **[Audio & render cadence](audio-render-cadence.html)** to explore independent callback arrivals, bounded app drains, and spectrum generations at 120/60 Hz. Its complete reference is [Audio delivery, analysis bus, and render cadence](../audio_render_cadence_architecture.md).

Open **[GPU rendering with wgpu](gpu-rendering.html)** to follow a waveform
lane from Rust spans through a reusable upload slot and WGSL draw.
Change the draw condition to see where the CPU coverage mesh rejoins the
same native render pass.

Each guide provides an interactive SVG study, a replayable pipeline, mechanism notes, comparison cases, and its complete source reference. In the source reference, open a category to see its subsections. A search for a pattern shows its parent category. A search for the category title shows its patterns. “Expand matches” opens the results, and contents links open the full path to their target. Raw Markdown snapshots are bundled in `assets/*.source.md`. Repository code and supplementary document links go to GitHub and require a connection; the nine guides and their references stay local.

Animations start only on request. Sliders and selects also work without playback. “Motion off” stops local playback and suppresses transitions; the operating system’s reduced-motion preference starts the site in that mode. Clicking a play control deliberately enables playback. Animated studies stop when hidden or scrolled out of view. Static figures, summaries, navigation, and expandable source sections remain available without JavaScript. Mermaid diagrams fit the reading column. Click a diagram or focus **Enlarge** and press Enter to open its full-screen preview. Use **+** and **−** to zoom, **Fit** to see the whole diagram, and **Close** or Escape to return to the same section.

## Content and limits

These are teaching models, with simplifications stated beside each figure.
They use calculated examples and cite production behavior. The waveform
model computes the packed upload size and illustrates the callback and
fallback routes. See each source reference for the scope of recorded
measurements and validation.

The original Markdown guides and DSP README remain the source of truth. `sources.json` records each source file, its date, and a SHA-256 digest of the local snapshot; `home` tracks `dsp/README.md` and `guides` tracks the nine topic references. Snapshots include existing uncommitted documentation edits. Refresh after changing a source; update the authored explanations when its algorithm or contract changes. A hash check detects source drift but cannot determine whether an explanation remains technically accurate.

## Maintenance

The site uses [visual-explainer](https://github.com/nicobailon/visual-explainer/tree/main/plugins/visual-explainer) 0.15.0, its Blueprint register, SVG flows, and scene players. Its MIT license is preserved in [assets/visual-explainer-LICENSE.txt](assets/visual-explainer-LICENSE.txt). The authoring renderer inlines its kit in each output page. The final pass removes Google Fonts links so the site remains offline; local serif, sans, and monospace font stacks are used.

- `scripts/guides.mjs`: authored explanations, controls, and source-section mappings.
- `scripts/signal-path.mjs`: the home-page signal path, input/dependency figures, and bus-cycle scenes, sourced from the DSP README.
- `assets/models.js`: deterministic illustrative geometry and readouts, shared by generation and the browser.
- `assets/atlas.js`: controls, navigation filtering, reference search, and playback lifecycle.
- `assets/atlas.css` holds the screen palette and print rules. The navy background (`#0C1333`) comes from `themes/purple.json` with the 327° hue shift in `appconfig.json`. The orange accent (`#F0641D`) comes from the star in the app icon.
- Refresh copies the master artwork from `resources/app_icon/peaktrace-icon.svg` to `assets/peaktrace-icon.svg` for the navigation and browser tab.
- `scripts/generate.mjs`: reads the DSP README and parent guides, resolves links relative to their source folders, snapshots their exact text, renders HTML, and writes source provenance.
- `*.src.html`: generated visual-explainer inputs. Edit the authoring files above, then regenerate.
- `*.html`: ready-to-open outputs. No authoring tools are needed to view them.

Run the dependency-free checks:

```sh
npm run check
```

They check local links and fragments, runtime assets, source hashes, model boundaries and extreme control settings. Each HTML reference must preserve its Markdown section hierarchy and include a labeled SVG for every Mermaid fence.

To check Mermaid syntax in the DSP README and all nine guide sources, install the optional parser in the ignored authoring directory and run the diagram check.

```sh
npm install --prefix .tools --cache .tools/npm-cache --no-audit --no-fund --ignore-scripts mermaid@11.17.2 jsdom@29.1.1
npm run check:diagrams
```

The syntax check reports the source filename and line for each diagram. During refresh, visual-explainer compiles Mermaid fences into inline SVG. The diagrams open offline with JavaScript disabled, and the bundled Markdown keeps the editable notation.

Only refreshing the generated pages needs optional authoring tools. Install them inside the ignored `.tools/` directory:

```sh
npm install --prefix .tools --cache .tools/npm-cache --no-audit --no-fund --ignore-scripts visual-explainer@0.15.0 playwright-core@1.64.1
PLAYWRIGHT_BROWSERS_PATH="$PWD/.tools/browsers" node .tools/node_modules/playwright-core/cli.js install chromium-headless-shell
npm run refresh
```

Refresh runs visual-explainer’s renderer and browser checks, then opens the Markdown diagrams at 390 px and 1,280 px. It checks column fit, preview zoom and keyboard focus after closing. A separate mobile pass checks the fitted diagrams with JavaScript disabled. Run `npm run check:diagram-layout` to repeat those browser checks on an existing build.

Inspect the emitted contact sheets and address reported errors. Logs live in ignored `.validation/` and downloaded tooling stays in `.tools/`. Run `./scripts/ci_local.sh` before committing.

The project entrypoint is [`.agents/skills/visual-explainer/SKILL.md`](../../.agents/skills/visual-explainer/SKILL.md). It preserves a local subset of the upstream 0.15.0 instructions and references, with the offline atlas workflow and upstream links for other formats.
