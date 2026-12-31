# Data Hub

Data Hub is an open-source data platform for lab instruments. It uploads data from lab instrument PCs to your own cloud, so anyone in your lab can get to it from their browser or their agent.

You host Data Hub on your own cloud accounts, so your lab's data stays on systems you control. The code is MIT licensed and free to use.

[Documentation](https://datahub.arcadiascience.com/docs) · [Deploy Data Hub](https://datahub.arcadiascience.com/docs/self-hosting) · [Publication](https://doi.org/10.57844/arcadia-kdw3-emfz) · [Report an issue](https://github.com/Arcadia-Science/data-hub/issues)

<!-- This is one of the docs site's screenshots, retaken by `make docs-screenshots`. -->
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/site/public/images/home.dark.webp">
  <img alt="The Data Hub dashboard, showing run counts, instrument status, and a table of recent runs" src="docs/site/public/images/home.webp">
</picture>

## How it works

```mermaid
flowchart TB
    W[Watcher on each<br/>instrument PC]
    subgraph cloud [Your cloud accounts]
        direction LR
        S3[(S3)] <-->|files| L[Lambda]
        L -->|metadata| APP[Web app, API,<br/>and MCP server]
        APP --> DB[(PostgreSQL)]
    end
    W -->|new files| cloud
    cloud --> B[Browsers]
    cloud --> A[Agents]
    cloud --> P[Scripts]
    style cloud fill:transparent,stroke:#8b949e
```

1. A small service called the watcher runs on each instrument PC. It waits for the instrument to finish writing each new file, groups the files from one acquisition into a run, and uploads them to S3.
2. Each upload starts an AWS Lambda. For a supported instrument, the Lambda reads settings such as the wavelength and builds previews such as a contrast-enhanced gel image. The Lambda never changes the raw file.
3. The run appears in the [web app](https://datahub.arcadiascience.com/docs/browse-runs), the [REST API](https://datahub.arcadiascience.com/docs/api), and the [MCP server](https://datahub.arcadiascience.com/docs/mcp), so people, scripts, and agents all work from the same data.

Data Hub processes files from [these instruments](https://datahub.arcadiascience.com/docs/instrument-preprocessing#supported-instruments-at-a-glance): SpectraMax iD3 and iD5 plate readers, the Azure 600 gel doc, the Azure Cielo qPCR, the Agilent 4150 TapeStation, the Cytiva ÄKTA FPLC, the Epson V700 scanner, the Hina microscope (Nikon ND2 files), the DishCam time-lapse camera, and the Unchained Labs Aunty. Files from any other instrument still upload, and you can search and download them, but they get no extracted metadata or previews.

[Architecture](docs/developer/architecture.md) explains the full data flow and the main design decisions.

## Get started

Deploy Data Hub once, connect one instrument PC, and see its data in the web app. Then add the rest of your instruments one at a time.

- **Deploy it**: read [Deploy Data Hub](https://datahub.arcadiascience.com/docs/self-hosting) for what you need and the order of the steps, then follow [First-time deployment](docs/developer/first-time-deployment.md) for the commands.
- **Use it**: [set up an instrument](https://datahub.arcadiascience.com/docs/set-up-an-instrument), then [browse its runs](https://datahub.arcadiascience.com/docs/browse-runs).
- **Work on the code**: follow [Local development](docs/developer/local-development.md) to run the web app, API, and database with no AWS or Google credentials. The [developer docs](docs/developer/README.md) also cover the watcher, the Lambda, testing, and code conventions.

## Repository layout

| Folder | What's in it |
| --- | --- |
| [`web/`](web/) | The Next.js web app, REST API, and MCP server. It runs on Vercel with a PostgreSQL database. |
| [`lambda/`](lambda/) | The AWS Lambda that processes uploaded files and builds zip downloads of runs. |
| [`watcher/`](watcher/) | The watcher, a command-line program published to PyPI as `data-hub-watcher`. |
| [`packages/shared/`](packages/shared/) | Python code that the Lambda and the watcher share. |
| [`packages/test-watchers/`](packages/test-watchers/) | A developer command that runs real watchers on pretend instrument PCs, for trying out changes. |
| [`infra/`](infra/) | AWS templates for the S3 buckets, the Lambda, the IAM roles, and the test watchers' machines. |
| [`docs/site/`](docs/site/) | The public docs site. |
| [`docs/developer/`](docs/developer/) | Docs for people who work on Data Hub or host it. |

## Citation and license

If you use Data Hub in your research, cite [Data Hub: Automated capture and processing of lab instrument data](https://doi.org/10.57844/arcadia-kdw3-emfz). To copy the citation, use **Cite this repository** in the GitHub sidebar.

Data Hub is released under the [MIT License](LICENSE). Copyright (c) 2026 Arcadia Science.

“Data Hub” and “Arcadia Science”, along with related names and logos, are marks of Arcadia Science. The MIT License covers the source code only and does not grant any right to use these names or logos.
