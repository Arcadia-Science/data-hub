---
title: TapeStation runs show their tape type
docs: https://datahub.arcadiascience.com/docs/instrument-preprocessing#agilent-4150-tapestation
---

TapeStation runs now get their **Tape Type** badge, such as `gDNA` or `HSD1000`. Processing a run's PDF used to look for the tape type in the PDF's name, which never includes it. It now reads the tape type from the names of the run's CSV exports, or from the run ID when the CSVs haven't arrived yet.

Runs processed before this change get the badge once their PDF is reprocessed. On the run page, select the PDF in the files table and choose **Reprocess**. Reprocessing the whole run also reprocesses its CSVs, which the TapeStation processor doesn't accept, so they would show **Failed**.
