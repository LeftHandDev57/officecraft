# OfficeCraft for OpenCloud

An OpenCloud Web extension that opens `.docx .docm .dotx .odt .rtf .xlsx .xlsm .pptx .potx .ppsx .pdf`
in OfficeCraft's browser build, in place of a WOPI office server (Euro-Office / OnlyOffice /
Collabora). It also adds "OfficeCraft document / spreadsheet / presentation" to the **New** menu.

## How it works

The extension's editor (`src/App.vue`) frames `/craft/officecraft/?host=parent` and talks to it
through the bridge in `../../src/host.rs`:

| Message | Direction | Meaning |
|---|---|---|
| `officecraft:ready` | app → page | The suite is running; the page sends the file. |
| `officecraft:open { name, bytes }` | page → app | Open this file (empty bytes = a blank new file). |
| `officecraft:save { name, saveAs, bytes }` | app → page | Save. Same name → saved over the opened file through OpenCloud's AppWrapper (ETag conflict checks). Another name (Export as PDF, Save As) → written next to it in the same folder. |
| `officecraft:dirty { dirty }` | app → page | Unsaved work; the page guards leaving. |
| `officecraft:failed { error }` | app → page | No WebGPU/WebGL2 etc. |

The bridge only answers a parent on the **same origin**, so the OfficeCraft build must be served
from the OpenCloud host itself (on the NAS, Caddy serves `/opt/stacks/caddy/data/craft` at
`https://drive.lefthanddev.com/craft/`).

## Build and deploy

The NAS runs OpenCloud **9.1.1**. Build the extension with the pinned ESM / Module
Federation toolchain in this directory. The manifest entrypoint should be a
`js/remoteEntry-*.mjs` file.

```sh
cd integrations/opencloud
npm install
npm run build
```

Deploy the complete `dist/` directory to
`/media/tank/AppData/opencloud/data/web/assets/apps/officecraft/` on the NAS.
Verify that `/config.json` advertises the new remote entrypoint and that the extension
opens an Office file from the drive.

Build and deploy the OfficeCraft web app separately:

```sh
CRAFT_FONTS_DIR=~/craft-fonts trunk build --release
rsync -a --delete dist/web/ minisforum:/opt/stacks/caddy/data/craft/officecraft/
```

`src/manifest.json`'s `config.url` (default `/craft/officecraft/`) can be overridden per server in
OpenCloud's `apps.yaml` under `officecraft: config: url:`.
