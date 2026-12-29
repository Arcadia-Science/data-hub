import { ImageCarouselReport } from "@/components/runs/image-carousel-report";
import { MediaCarouselReport } from "@/components/runs/media-carousel-report";
import { PdfCarouselReport } from "@/components/runs/pdf-carousel-report";
import { RamanReportSection } from "@/components/runs/raman-report-section";
import { RunFilesMetadataLayout } from "@/components/runs/run-files-metadata-layout";
import { RunFilesSection } from "@/components/runs/run-files-section";
import { RunHeader } from "@/components/runs/run-header";
import { RunMetadata } from "@/components/runs/run-metadata";
import {
  type ReportSectionFile,
  RunReportSection,
} from "@/components/runs/run-report-section";
import { VideoCarouselReport } from "@/components/runs/video-carousel-report";
import type {
  RawWellRow,
  RunDetail as RunDetailType,
  RunFileRow,
  RunFileStats,
  RunFilesPage,
} from "@/lib/api/instrument-runs";
import type { AuntyPlateData } from "@/lib/runs/aunty";
import type { LocalCopy } from "@/lib/runs/local-copy";
import type { QpcrMeltingPlateData } from "@/lib/runs/qpcr-melting";
import type { ReportItemsPage } from "@/lib/runs/report-items";

export const RunDetail = {
  Header: RunHeader,
  Metadata: RunMetadata,
  Files: RunFilesSection,
  FilesMetadataLayout: RunFilesMetadataLayout,
  Report: RunReportSection,
  ImageCarousel: ImageCarouselReport,
  MediaCarousel: MediaCarouselReport,
  PdfCarousel: PdfCarouselReport,
  RamanReport: RamanReportSection,
  VideoCarousel: VideoCarouselReport,
};

export interface RunDetailProps {
  // Rendered in the summary card's "Ran By" field. Parent composes the
  // attribution UI so server-only user/session wiring stays at the page.
  attributionsSlot: React.ReactNode;
  // Parsed Aunty plate JSON plus the curves CSV file id for the modal.
  auntyPlate: AuntyPlateData | null;
  // Aggregate per-run file counts (footer summary, variant counts).
  fileStats: RunFileStats;
  // Current page of the server-paginated files table.
  files: RunFileRow[];
  filesDeletedCount: RunFilesPage["deletedCount"];
  filesDownloadableCount: RunFilesPage["downloadableCount"];
  filesPagination: RunFilesPage["pagination"];
  // Files off the current page that the file window reaches from it.
  filesRelated: RunFilesPage["related"];
  instrumentId: string;
  // What became of the run's files on the instrument PC.
  localCopy: LocalCopy;
  // The "Lab Notebooks" section between the summary card and the files.
  // Parent composes it, like `attributionsSlot`.
  notebooksSlot: React.ReactNode;
  // Parsed qPCR melting-curve plate JSON plus the tidy CSV file id.
  qpcrMeltingPlate: QpcrMeltingPlateData | null;
  // Processed + PDF files for the report sections.
  reportFiles: ReportSectionFile[];
  // First window of the run's seekable report items, for the variant's
  // viewer. Empty for instruments without one.
  reportItems: ReportItemsPage;
  run: RunDetailType;
  runId: string;
  // Previous/next run navigation for the header. Parent composes it so the
  // server-side neighbor lookup stays at the page, like `attributionsSlot`.
  runNavSlot: React.ReactNode;
  wellData: RawWellRow[];
}
