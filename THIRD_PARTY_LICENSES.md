# Third-Party Licenses

This project includes code and binaries from the following open source projects.

## Claude Code runtime (derived source)

The root `src/` runtime is derived from third-party source code. EchoFlow Code
claims no copyright in those portions and grants no licence to them.

This repository's first commit carried the following notice. It is preserved
here verbatim as the provenance record for the derived portions:

> DISCLAIMER AND LICENSE
>
> Copyright (c) 2026 Anthropic, PBC. All rights reserved for the original source code.
>
> This repository is based on the Claude Code source code leaked from the Anthropic
> npm registry on 2026-03-31. All original source code copyrights belong to Anthropic.
>
> THIS SOFTWARE IS PROVIDED FOR EDUCATIONAL AND RESEARCH PURPOSES ONLY.
>
> The purpose of this repository is to facilitate the study and research of AI Agent
> engineering, including but not limited to:
> - Agent architecture and design patterns
> - Tool use and function calling mechanisms
> - Multi-agent orchestration
> - Terminal UI (TUI) implementation for AI applications
> - MCP (Model Context Protocol) integration
>
> RESTRICTIONS:
>
> 1. This software SHALL NOT be used for any commercial purposes.
> 2. This software SHALL NOT be used to compete with or replicate Anthropic's
>    commercial products or services.
> 3. This software SHALL NOT be redistributed, sublicensed, or sold in any form.
> 4. Users SHALL comply with all applicable laws and regulations in their jurisdiction.
>
> NO WARRANTY:
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
> INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A
> PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT
> HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
> OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
> SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
>
> By using this software, you acknowledge that:
> - You understand this is leaked source code and all original rights belong to Anthropic.
> - You will use it solely for learning and research of Agent engineering.
> - You assume all legal risks and responsibilities arising from the use of this software.

### Licensing history of the derived portions

Recorded from this repository's own git history, so the change in statements is
auditable:

| Commit | Date | What the repository's LICENSE said |
| --- | --- | --- |
| `8bb3c0e11` | 2026-04-04 | The disclaimer quoted above. |
| `9e9b5eeea` | 2026-07-29 | Replaced the disclaimer with an MIT licence under a different copyright holder (`cc-haha`). A repository cannot relicense third-party proprietary source by editing its own LICENSE file, so this did not widen anyone's rights to the derived portions. The notice above remains the record of provenance. |
| `629ed2a2e` | 2026-09-17 | Copyright line changed to `LiuGuangHS / EchoFlow Code`, MIT text retained. |
| — | 2026-10-26 | Original work moved to a proprietary licence in `LICENSE`. Derived portions remain third-party and are not covered by it. |

### Computer Use MCP

The derived runtime notice above covers the original Computer Use MCP code
in `src/vendor/computer-use-mcp/`. The host bridge entered this repository in
`e8f42840a`. Commit `b8a90626c` separated the Windows pixel dispatcher from
the macOS implementation. Local adaptations preserve global consent, check
host permissions around session lock acquisition, and handle legacy monitor
identifiers. The platform regressions live in `platformRouting.test.ts`.

### Open item

`src/` is large and is being progressively replaced with independently written
code. Until that completes, any distribution of this product needs legal review
of the derived portions. This file records provenance; it is not that review.

## DeepSeek Harness (dsh)

- Project: DeepSeek Harness (https://github.com/deepseek-ai/deepseek-harness), consumed as npm packages under the `@deepseek-ai` scope
- The native text worker, ACP server and Host entry under `harness/` use DeepSeek Harness.
- The manifest and npm lock pin the DSH packages to `0.2.1-rc.5`.
- MIT License. Copyright (c) 2026 DeepSeek.
- `@deepseek-ai/dsh-hmr` carries its own MIT notice. Copyright (c) 2021-present Shigma.
- Scope of use: unmodified npm dependency. No dsh source is vendored, copied, or modified in this repository; EchoFlow's own profile, bundles, and seam client live separately under `harness/`.
- Not included: the on-demand `@deepseek-ai/dsh-subagent-claude-code` bundle, which carries Anthropic-originated platform payloads, is not part of this project's dependency graph.

## Agent Client Protocol TypeScript SDK

- Project: Agent Client Protocol TypeScript SDK (https://github.com/agentclientprotocol/typescript-sdk)
- Included as: the client half of the ACP seam under `harness/src/acpClient.js`, and the product-side driver at `src/server/runtime/dshDriver.ts`; both speak the protocol to the dsh runtime
- Version: 1.4.0 (pinned exactly)
- License: Apache-2.0
- Scope of use: unmodified npm dependency; no SDK source is vendored or modified.

## Gaxios fetch declarations

Copyright 2018 Google LLC. Gaxios is distributed under Apache-2.0 and
includes the license in `gaxios/LICENSE`. The root Bun installation applies
`patches/gaxios-types-7.1.4.patch` to 7.1.4. The independent Harness npm
installation runs `harness/scripts/patch-gaxios.mjs` for 7.3.1. Both changes
apply only to the ESM and CommonJS `gaxios.d.ts` declarations. They backport
the private `FetchCompliance` call signature from 8.4.0
so the transport checks Fetch parameters and return values independently of
Bun's static `fetch.preconnect` extension. The public method retains its
generic request overload. Remove each patch when its Google authentication
dependencies accept the upstream fix.
[Root release](https://www.npmjs.com/package/gaxios/v/7.1.4) · [Harness release](https://www.npmjs.com/package/gaxios/v/7.3.1) · [Upstream fix](https://www.npmjs.com/package/gaxios/v/8.4.0) · [License](https://www.apache.org/licenses/LICENSE-2.0)

## React reconciler type declarations

EchoFlow AgentMates patches the `HostTransitionContext` property in
`@types/react-reconciler` 0.33.1 to accept the public context returned by
React 19 `createContext`. The patch applies only to `index.d.ts`.
The published declarations credit Nathan Bierema, Zhang Haocong and Mathieu Dutour.
[Published source](https://www.npmjs.com/package/@types/react-reconciler/v/0.33.1)

MIT License

Copyright (c) Microsoft Corporation.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE

## Baileys declaration patches

EchoFlow AgentMates applies two declaration-only patches in `adapters/patches/`.
The WhatsApp adapter uses `@whiskeysockets/baileys` 7.3.1 by Rajeh Taher.
Its link preview options reference the dispatcher from undici's request type.
The generated declarations for `baileys-core` 0.6.1 by João Lucas use the
package's `BinaryNode` for both inputs read by `js_to_node_ref`.
Both packages declare the MIT license.
[Baileys](https://github.com/WhiskeySockets/Baileys/tree/0a8550e56691ac99b1ca35d4f06cf5bd87c38132/packages/baileys)
[Core](https://github.com/WhiskeySockets/Baileys/tree/7488b13da32ae363dcb39d90e3354d720d2a7e0f/packages/core)

MIT License

Copyright (c) 2026 Rajeh Taher/WhiskeySockets

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## MCP Bundles

EchoFlow AgentMates uses the unmodified browser entry point of
`@anthropic-ai/mcpb` 2.1.2 to validate MCPB and legacy DXT manifests and
generate server configurations in the CLI and packaged sidecars.
The npm package identifies commit `2a788100a60db19a6b1c018fb1cf84ae85de9537`.
[Upstream source](https://github.com/anthropics/mcpb/tree/2a788100a60db19a6b1c018fb1cf84ae85de9537)

MIT License

Copyright 2025 Anthropic, PBC.

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## ripgrep

- Project: ripgrep (https://github.com/BurntSushi/ripgrep)
- Included as: platform-specific desktop search executable
- Version: 15.1.0
- License: dual-licensed under MIT or the Unlicense
- License texts: bundled beside the executable under `ripgrep-licenses/`

## pdf.js

- Project: pdf.js (https://github.com/mozilla/pdf.js), distributed as `pdfjs-dist`
- Included as: the PDF engine and its worker, loaded when a PDF is opened in the workspace, and the run-time data files it reads, emitted beside the app under `assets/pdfjs-<version>/`
- Adapted in: `desktop/src/components/workspace/surfaces/document/pdfPage.css` (the text-layer rules of `web/pdf_viewer.css`)
- Version: 6.3.289
- License: Apache-2.0
- Bundled data files, each folder shipped unmodified with its own license files:
  - `cmaps/`: character maps, Copyright 1990-2009 Adobe Systems Incorporated (BSD-style license, `cmaps/LICENSE`)
  - `standard_fonts/`: Foxit fonts (Copyright PDFium Authors, BSD-3-Clause, `LICENSE_FOXIT`) and Liberation Sans fonts (Liberation Font License, GNU GPL v2 with a font exception, `LICENSE_LIBERATION`), kept as separate data files
  - `wasm/`: image decoders OpenJPEG (BSD-2-Clause), JBIG2 from PDFium (BSD-3-Clause) and qcms (MIT), with pdf.js' wrappers for them; each license is in a `LICENSE_*` file beside the decoder
  - `iccs/`: an ICC colour profile (CC0 1.0, `iccs/LICENSE`)

## claude-tap

- Project: claude-tap (https://github.com/liaohch3/claude-tap)
- Adapted in: `desktop/src/lib/trace/sse.ts` (SSE stream reassembly, ported from Python to TypeScript)
- License: MIT

```
MIT License

Copyright (c) 2025 liaohch3

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Base UI

The desktop project and workspace menus, reasoning effort controls, tooltips
and dropdown triggers use
[`@base-ui/react` 1.10.0](https://www.npmjs.com/package/@base-ui/react/v/1.10.0)
for menu navigation, popup positioning, focus management, trigger composition
and slider input.

```
MIT License

Copyright (c) 2019 Material-UI SAS

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
