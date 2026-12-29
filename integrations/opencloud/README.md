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
from the OpenCloud host itself (a web server there serves the craft builds at
`https://drive.lefthanddev.com/craft/`).

For Save As and exports, the extension keeps the latest bytes for each requested name in memory
until the upload succeeds. If an upload fails, choose **Retry** in the editor before leaving.
Saving again under that name replaces the pending bytes with the latest version. A successful
copy normally keeps its chosen name. Before updating it, the extension downloads the copy
once to check that it still matches the last upload, then writes conditionally using the ETag.
This protects edits made even between the SDK's upload and its metadata lookup. If the copy
has changed, retrying looks for a free name. Without an ETag or Web Crypto, the next save
also uses a free name.

## Local checks

Use Node 22.12+ in this directory. The tests mount the extension with a synthetic iframe,
an in-memory router and a mock WebDAV client. They require no OpenCloud server.

```sh
npm install
npm test
npm run check:types
npm run build
```

## Build and deploy

The server runs OpenCloud **9**, whose web UI loads extensions as ESM / Module Federation
bundles. Build the extension with the pinned toolchain in this directory; the manifest
entrypoint should be a `js/remoteEntry-*.mjs` file.

```sh
cd integrations/opencloud
npm install
npm run build
# OPENCLOUD_HOST, OPENCLOUD_DATA and OPENCLOUD_STACK are your own server's ssh name and paths
rsync -a --delete dist/ "$OPENCLOUD_HOST:$OPENCLOUD_DATA/web/assets/apps/officecraft/"
ssh "$OPENCLOUD_HOST" "cd $OPENCLOUD_STACK && docker compose restart"
```

Deploy the complete `dist/` directory, then check that `/config.json` advertises the new remote
entrypoint and that the extension opens an Office file from the drive.

Build and deploy the OfficeCraft web app separately:

Build and deploy the OfficeCraft web app separately:

```sh
CRAFT_FONTS_DIR=~/craft-fonts trunk build --release
rsync -a --delete dist/web/ "$OPENCLOUD_HOST:$CRAFT_WEB_ROOT/officecraft/"   # the folder served at /craft/
```

`src/manifest.json`'s `config.url` (default `/craft/officecraft/`) can be overridden per server in
OpenCloud's `apps.yaml` under `officecraft: config: url:`.
