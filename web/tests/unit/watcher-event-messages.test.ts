import { describe, expect, it } from "vitest";
import { watcherEventTypeEnum } from "@/lib/db/schema";
import {
  describeEvent,
  EVENT_TYPE_OPTIONS,
  eventTypeLabel,
  runIdFromS3Key,
} from "@/lib/watchers/event-messages";

function describe_(
  eventType: string,
  message: string,
  details: unknown = null
) {
  return describeEvent({ eventType, message, details });
}

function error(
  kind: string,
  details: Record<string, unknown> = {},
  message = ""
) {
  return describe_("error", message, { kind, ...details });
}

describe("describeEvent: event types", () => {
  it("update_started", () => {
    const event = describe_(
      "update_started",
      "Upgrading watcher 1.4.1 -> 1.4.2",
      {
        current_version: "1.4.1",
        target_version: "1.4.2",
      }
    );
    expect(event.label).toBe("Update started");
    expect(event.text).toBe("Updating from 1.4.1 to 1.4.2");
    expect(event.tone).toBe("update");
  });

  it("update_succeeded", () => {
    const event = describe_(
      "update_succeeded",
      "Restarted into upgraded watcher",
      {
        previous_version: "1.4.1",
        target_version: "1.4.2",
      }
    );
    expect(event.label).toBe("Update finished");
    expect(event.text).toBe("Restarted into version 1.4.2 (was 1.4.1)");
  });

  it("update_succeeded without a previous version", () => {
    const event = describe_("update_succeeded", "", {
      target_version: "1.4.2",
    });
    expect(event.text).toBe("Restarted into version 1.4.2");
  });

  it("update_failed", () => {
    const event = describe_(
      "update_failed",
      "Watcher upgrade to 1.4.2 failed: x",
      {
        current_version: "1.4.1",
        target_version: "1.4.2",
        reason: "x",
      }
    );
    expect(event.label).toBe("Update failed");
    expect(event.tone).toBe("error");
    expect(event.text).toBe("Couldn't update from 1.4.1 to version 1.4.2");
  });

  it("update_failed from a restart check names the previous version", () => {
    const event = describe_("update_failed", "", {
      previous_version: "1.4.1",
      target_version: "1.4.2",
    });
    expect(event.text).toBe("Couldn't update from 1.4.1 to version 1.4.2");
  });

  it("watcher_started keeps the watcher's own sentence", () => {
    const event = describe_("watcher_started", "Service started on LAB-PC-01");
    expect(event.label).toBe("Started");
    expect(event.text).toBe("Service started on LAB-PC-01");
  });

  it("watcher_started after a settings change", () => {
    expect(
      describe_(
        "watcher_started",
        "Service restarted on LAB-PC-01 with config revision 3"
      ).text
    ).toBe("Service restarted on LAB-PC-01 to apply settings revision 3");
    expect(
      describe_(
        "watcher_started",
        "Watcher restarted on LAB-PC-01 with its previous config"
      ).text
    ).toBe("Watcher restarted on LAB-PC-01 with its previous settings");
  });

  it("file_uploaded names the file and lists what is known about it", () => {
    const event = describe_("file_uploaded", "Uploaded plate-1.csv", {
      s3_key: "plate-reader-a/run-0001/plate-1.csv",
      size_bytes: 3_984_588,
      part_count: 1,
    });
    expect(event.label).toBe("File uploaded");
    expect(event.tone).toBe("success");
    expect(event.text).toBe("Uploaded plate-1.csv");
    expect(event.message).toEqual([
      { kind: "text", text: "Uploaded " },
      { kind: "file", name: "plate-1.csv" },
    ]);
    expect(event.facts).toEqual([
      { kind: "value", label: "Size", value: "3.8 MB" },
      { kind: "run", runId: "run-0001" },
      { kind: "note", text: "Uploaded in one part" },
    ]);
  });

  it("file_uploaded in several parts, with no message to read the name from", () => {
    const event = describe_("file_uploaded", "", {
      s3_key: "plate-reader-a/run-0001/big.nd2",
      part_count: 4,
    });
    expect(event.text).toBe("Uploaded big.nd2");
    expect(event.facts).toEqual([
      { kind: "run", runId: "run-0001" },
      { kind: "note", text: "Uploaded in 4 parts" },
    ]);
  });

  it("file_uploaded without details still reads as a sentence", () => {
    expect(describe_("file_uploaded", "").text).toBe("Uploaded a file");
  });

  it("run_reported links the run", () => {
    const event = describe_("run_reported", "Run run-0001 reported", {
      run_id: "run-0001",
    });
    expect(event.label).toBe("Run reported");
    expect(event.message).toEqual([
      { kind: "text", text: "Run " },
      { kind: "run", runId: "run-0001" },
      { kind: "text", text: " reported" },
    ]);
  });

  it("run_reported reads the run from the message when details lack it", () => {
    expect(
      describe_("run_reported", "Run run-0002 reported").message[1]
    ).toEqual({
      kind: "run",
      runId: "run-0002",
    });
  });

  describe("watcher_stopped", () => {
    it.each([
      [
        "Service restarting for auto-update",
        "Service stopped to install an update",
      ],
      [
        "Watcher restarting for auto-update",
        "Watcher stopped to install an update",
      ],
      [
        "Service stopped: Windows is shutting down",
        "Service stopped because Windows is restarting or shutting down",
      ],
      [
        "Service stopped: its registration was deleted on Data Hub",
        "Service stopped because it was deregistered on Data Hub",
      ],
      ["Watcher stopped by user", "Watcher stopped by someone on the PC"],
      ["Service stopped", "Service stopped"],
    ])("%s", (message, text) => {
      const event = describe_("watcher_stopped", message);
      expect(event.label).toBe("Stopped");
      expect(event.text).toBe(text);
    });

    it("a plain stop that the final heartbeat marked as an update", () => {
      // The upgrade worker stops the Windows service from outside, so the
      // event's own message can't say why.
      const event = describe_("watcher_stopped", "Service stopped", {
        stop_reason: "auto_update",
      });
      expect(event.text).toBe("Service stopped to install an update");
    });

    it("a plain stop that the final heartbeat marked as a Windows shutdown", () => {
      const event = describe_("watcher_stopped", "Service stopped", {
        stop_reason: "system_shutdown",
      });
      expect(event.text).toBe(
        "Service stopped because Windows is restarting or shutting down"
      );
    });

    it("a plain stop that follows an update handed to the upgrade worker", () => {
      const event = describeEvent({
        eventType: "watcher_stopped",
        message: "Service stopped",
        details: null,
        afterUpdateStart: true,
      });
      expect(event.text).toBe("Service stopped to install an update");
    });

    it("a stop by someone is not an update stop, even after an update began", () => {
      const event = describeEvent({
        eventType: "watcher_stopped",
        message: "Watcher stopped by user",
        details: null,
        afterUpdateStart: true,
      });
      expect(event.text).toBe("Watcher stopped by someone on the PC");
    });

    it("an environment switch", () => {
      const event = describe_(
        "watcher_stopped",
        "Environment switched: staging -> production",
        {
          from: "staging",
          to: "production",
        }
      );
      expect(event.text).toBe(
        "Switched from the staging environment to production"
      );
    });

    it("the server's own note about cancelled uploads is not a stop", () => {
      const event = describe_(
        "watcher_stopped",
        "Reverted 2 pending upload request(s) — no online watcher to upload them",
        {
          kind: "upload_requests_cancelled",
          reason: "watcher_stopped",
          cancelled_count: 2,
        }
      );
      expect(event.label).toBe("Uploads cancelled");
      expect(event.text).toBe(
        "Cancelled 2 requested uploads because the watcher stopped"
      );
    });
  });

  describe("upload_failed", () => {
    it("a file that can't be read yet is waited for", () => {
      const event = describe_(
        "upload_failed",
        "Can't read a.csv yet (locked).",
        {
          will_retry: true,
          relative_path: "sub/a.csv",
          run_id: "run-0001",
        }
      );
      expect(event.label).toBe("File not ready");
      expect(event.tone).toBe("warning");
      expect(event.text).toBe(
        "sub/a.csv can't be read yet. The watcher will try again."
      );
      expect(event.facts).toEqual([{ kind: "run", runId: "run-0001" }]);
    });

    it.each([
      ["Upload failed: a.csv", "Couldn't upload a.csv"],
      [
        "Presigned URL request failed: a.csv",
        "Couldn't start the upload of a.csv",
      ],
      ["Hashing failed: a.csv", "Couldn't read a.csv to prepare the upload"],
      [
        "Upload notification failed: a.csv",
        "Uploaded a.csv, but couldn't tell Data Hub it arrived",
      ],
    ])("%s", (message, text) => {
      const event = describe_("upload_failed", message, { error: "boom" });
      expect(event.label).toBe("Upload failed");
      expect(event.tone).toBe("error");
      expect(event.text).toBe(text);
    });

    it("shows the run and the error of a failed upload, from its S3 key", () => {
      const event = describe_("upload_failed", "Upload failed: a.csv", {
        s3_key: "plate-reader/run-0001/a.csv",
        error: "Connection reset",
      });
      expect(event.facts).toEqual([
        { kind: "run", runId: "run-0001" },
        { kind: "value", label: "Error", value: "Connection reset" },
      ]);
    });

    it("prefers a run ID in the details to the one in the S3 key", () => {
      const event = describe_("upload_failed", "Upload failed: a.csv", {
        run_id: "run-0002",
        s3_key: "plate-reader/run-0001/a.csv",
      });
      expect(event.facts).toEqual([{ kind: "run", runId: "run-0002" }]);
    });

    it("a refusal because the run was deleted links the run", () => {
      const event = describe_(
        "upload_failed",
        "Upload refused: run run-0001 was deleted on Data Hub",
        { reason: "run_deleted", run_id: "run-0001" }
      );
      expect(event.text).toBe(
        "Upload refused: run run-0001 was deleted on Data Hub"
      );
      expect(event.message).toContainEqual({ kind: "run", runId: "run-0001" });
    });

    it("anything else keeps the watcher's words", () => {
      expect(describe_("upload_failed", "Something odd").text).toBe(
        "Something odd"
      );
    });
  });

  describe("config_synced", () => {
    it("an applied revision", () => {
      const event = describe_("config_synced", "Applied config revision 3", {
        kind: "config_revision_applied",
        revision: 3,
      });
      expect(event.label).toBe("Settings applied");
      expect(event.text).toBe("Applied settings revision 3");
    });

    it.each([
      [
        "startup",
        "Sent the settings file to Data Hub when the watcher started",
      ],
      [
        "init",
        "Sent the settings file to Data Hub when the watcher was set up",
      ],
      [
        "edit",
        "Sent the settings file to Data Hub after the settings file was edited",
      ],
      [
        "open",
        "Sent the settings file to Data Hub after the settings file was opened",
      ],
      [
        "env-switch",
        "Sent the settings file to Data Hub after the watcher switched environment",
      ],
      [
        "config_revision",
        "Sent the settings file to Data Hub to apply a settings change",
      ],
      [
        "migration",
        "Sent the settings file to Data Hub as the watcher moved its settings from the file into Data Hub",
      ],
      ["something-new", "Sent the settings file to Data Hub"],
    ])("a push on %s", (trigger, text) => {
      const event = describe_(
        "config_synced",
        `Config synced (trigger=${trigger})`,
        { trigger }
      );
      expect(event.label).toBe("Settings synced");
      expect(event.text).toBe(text);
    });

    it("a change of watch folder cancels requested uploads", () => {
      const event = describe_(
        "config_synced",
        "Cancelled 3 pending upload request(s)",
        {
          kind: "upload_requests_cancelled",
          cancelled_count: 3,
          previous_watch_directory: "D:\\Old",
          watch_directory: "D:\\New",
        }
      );
      expect(event.label).toBe("Uploads cancelled");
      expect(event.text).toBe(
        "Cancelled 3 requested uploads because the watch folder changed"
      );
      expect(event.facts).toEqual([
        { kind: "value", label: "Was", value: "D:\\Old" },
        { kind: "value", label: "Now", value: "D:\\New" },
      ]);
    });

    it("a message with no details is kept", () => {
      expect(describe_("config_synced", "Config synced from server").text).toBe(
        "Config synced from server"
      );
    });
  });

  describe("uploads_failed", () => {
    it("says how many files couldn't upload, links the run and names the folder", () => {
      const event = describe_("uploads_failed", "", {
        kind: "uploads_failed",
        run_id: "run-0001",
        reason: "folder_missing",
        folder: "projects/run-0001",
        failed_count: 129,
      });
      expect(event.label).toBe("Couldn't upload");
      expect(event.tone).toBe("error");
      expect(event.text).toBe(
        "Couldn't upload 129 files in run run-0001: folder no longer on the instrument PC"
      );
      expect(event.message).toContainEqual({ kind: "run", runId: "run-0001" });
      expect(event.facts).toContainEqual({
        kind: "value",
        label: "Folder",
        value: "projects/run-0001",
      });
    });

    it("falls back to the stored message for a reason it doesn't know", () => {
      const event = describe_("uploads_failed", "Couldn't upload 2 files", {
        kind: "uploads_failed",
        run_id: "run-0001",
        reason: "something_new",
        failed_count: 2,
      });
      expect(event.label).toBe("Couldn't upload");
      expect(event.text).toBe("Couldn't upload 2 files");
    });
  });

  describe("upload_requests_cancelled", () => {
    it("a deleted run links the run", () => {
      const event = describe_("upload_requests_cancelled", "", {
        kind: "upload_requests_cancelled",
        reason: "run_deleted",
        run_id: "run-0001",
        cancelled_count: 1,
      });
      expect(event.label).toBe("Uploads cancelled");
      expect(event.text).toBe(
        "Cancelled 1 requested upload because run run-0001 was deleted"
      );
      expect(event.message).toContainEqual({ kind: "run", runId: "run-0001" });
    });

    it.each([
      ["watcher_deregistered", "the watcher was deregistered"],
      ["instrument_retired", "the instrument was retired"],
      ["watcher_offline_sweep", "the watcher stopped checking in"],
    ])("%s", (reason, because) => {
      const event = describe_("error", "", {
        kind: "upload_requests_cancelled",
        reason,
        cancelled_count: 2,
      });
      expect(event.label).toBe("Uploads cancelled");
      expect(event.text).toBe(
        `Cancelled 2 requested uploads because ${because}`
      );
    });
  });

  it("an event type added later gets a label written from its name", () => {
    const event = describe_("upload_queue_drained", "");
    expect(event.label).toBe("Upload queue drained");
    expect(event.text).toBe("Upload queue drained");
  });

  it("an event type added later keeps the watcher's message", () => {
    const event = describe_("some_new_type", "Something happened.");
    expect(event.label).toBe("Some new type");
    expect(event.text).toBe("Something happened.");
  });
});

describe("describeEvent: error kinds", () => {
  it("heartbeat_recovered is a missed heartbeat", () => {
    const event = error("heartbeat_recovered", {
      consecutive_failures: 1,
      gap_seconds: 61,
    });
    expect(event.label).toBe("Missed heartbeat");
    expect(event.text).toBe("Checked in again after missing 1 heartbeat");
    expect(event.facts).toEqual([
      { kind: "value", label: "Out of contact for", value: "2 minutes" },
    ]);
  });

  it("heartbeat_recovered after several misses", () => {
    expect(error("heartbeat_recovered", { consecutive_failures: 3 }).text).toBe(
      "Checked in again after missing 3 heartbeats"
    );
  });

  it("run_report_failed", () => {
    expect(error("run_report_failed", { run_id: "run-0001" }).text).toBe(
      "Couldn't report run run-0001 to Data Hub"
    );
    const deleted = error("run_report_failed", {
      run_id: "run-0001",
      reason: "run_deleted",
    });
    expect(deleted.text).toBe(
      "Run run-0001 was deleted on Data Hub, so its files aren't reported"
    );
    expect(deleted.facts).toEqual([{ kind: "run", runId: "run-0001" }]);
  });

  it("state_write_failed", () => {
    const event = error("state_write_failed", { run_id: "run-0001" });
    expect(event.label).toBe("Couldn't save");
    expect(event.text).toBe(
      "Couldn't save run run-0001 on the PC. The watcher will try again."
    );
  });

  it("config_sync_failed", () => {
    const event = error("config_sync_failed", { checksum: "abc", error: "x" });
    expect(event.label).toBe("Settings sync failed");
    expect(event.text).toBe("Couldn't send the settings file to Data Hub");
  });

  it("stability_timeout", () => {
    const event = error("stability_timeout", {
      path: "D:\\Data\\run\\big.nd2",
      max_wait_seconds: 600,
    });
    expect(event.label).toBe("File skipped");
    expect(event.text).toBe(
      "big.nd2 kept changing for over 10 minutes, so the watcher skipped it"
    );
  });

  it("stable_callback_failed", () => {
    const event = error("stable_callback_failed", { path: "/data/a.csv" });
    expect(event.label).toBe("File not processed");
    expect(event.text).toBe("The watcher couldn't process a.csv");
  });

  it("pattern_mismatch", () => {
    const event = error("pattern_mismatch", { relative_path: "sub/a.csv" });
    expect(event.label).toBe("File skipped");
    expect(event.text).toBe(
      "sub/a.csv doesn't match the run pattern, so the watcher skipped it"
    );
  });

  it("events_dropped", () => {
    expect(error("events_dropped", { dropped_count: 1 }).text).toBe(
      "1 watcher event didn't reach Data Hub"
    );
    expect(error("events_dropped", { dropped_count: 12 }).text).toBe(
      "12 watcher events didn't reach Data Hub"
    );
    expect(error("events_dropped").label).toBe("Events lost");
  });

  it("upload_queue_poll_failed", () => {
    const event = error("upload_queue_poll_failed", {
      consecutive_failures: 10,
    });
    expect(event.label).toBe("Upload check failed");
    expect(event.text).toBe(
      "Couldn't ask Data Hub for requested uploads (10 times in a row)"
    );
    expect(
      error("upload_queue_poll_failed", { consecutive_failures: 1 }).text
    ).toBe("Couldn't ask Data Hub for requested uploads");
  });

  it("update_check_failed", () => {
    const event = error("update_check_failed", { consecutive_failures: 3 });
    expect(event.label).toBe("Update check failed");
    expect(event.text).toBe(
      "Couldn't check for a new watcher version (3 times in a row)"
    );
  });

  it("queued_file_missing", () => {
    const event = error(
      "queued_file_missing",
      { expected_path: "D:\\Data\\a.csv" },
      "Queued file missing: a.csv"
    );
    expect(event.label).toBe("File missing");
    expect(event.text).toBe("Can't find a.csv on the PC to upload it");
    expect(
      error("queued_file_missing", { expected_path: "D:\\Data\\b.csv" }).text
    ).toBe("Can't find b.csv on the PC to upload it");
  });

  it("upload_request_cancelled", () => {
    const event = error("upload_request_cancelled", { attempts: 3 });
    expect(event.label).toBe("Upload request dropped");
    expect(event.text).toBe(
      "The watcher gave up on a requested upload after 3 tries"
    );
  });

  it("upload_retries_exhausted", () => {
    const event = error("upload_retries_exhausted", {
      relative_path: "a.csv",
      run_id: "run-0001",
    });
    expect(event.label).toBe("Upload gave up");
    expect(event.text).toBe("Stopped trying to upload a.csv");
    expect(event.facts).toEqual([{ kind: "run", runId: "run-0001" }]);
  });

  it("pending_upload_missing", () => {
    const event = error("pending_upload_missing", { relative_path: "a.csv" });
    expect(event.label).toBe("File missing");
    expect(event.text).toBe(
      "a.csv was waiting to upload, but it is no longer on the PC"
    );
  });

  it("watch_directory_unavailable", () => {
    const event = error("watch_directory_unavailable", {
      watch_directory: "D:\\Exports",
      reason: "watch_directory not found",
    });
    expect(event.label).toBe("Folder not found");
    expect(event.tone).toBe("warning");
    expect(event.text).toBe(
      "The watch folder D:\\Exports isn't available. The watcher is waiting for it."
    );
  });

  it("unsafe_upload_path", () => {
    const event = error("unsafe_upload_path", { file_id: 1 });
    expect(event.label).toBe("Upload refused");
    expect(event.text).toBe(
      "Refused to upload a file whose path leads outside the watch folder"
    );
  });

  it("config_revision_rejected", () => {
    const event = error("config_revision_rejected", {
      revision: 2,
      reason: "The watcher could not read the new watch folder on this PC.",
    });
    expect(event.label).toBe("Settings rejected");
    expect(event.text).toBe(
      "The watcher rejected settings revision 2. The watcher could not read the new watch folder on this PC."
    );
    expect(
      error("config_revision_rejected", { revision: 2, reason: null }).text
    ).toBe("The watcher rejected settings revision 2");
  });

  it("no_settings", () => {
    const event = error(
      "no_settings",
      {
        reason:
          "No settings yet. Run `data-hub-watcher config edit` on this PC.",
      },
      "No settings yet. Run `data-hub-watcher config edit` on this PC."
    );
    expect(event.label).toBe("No settings");
    expect(event.tone).toBe("warning");
    expect(event.text).toBe(
      "The watcher has no settings yet, so it is waiting. Run data-hub-watcher config edit on the instrument PC to set them."
    );
  });

  it("settings_unavailable", () => {
    const event = error("settings_unavailable", {
      reason: "Data Hub can't be reached.",
    });
    expect(event.label).toBe("Settings not loaded");
    expect(event.tone).toBe("warning");
    expect(event.text).toBe(
      "The watcher couldn't load its settings, so it is waiting. It tries again at each check-in."
    );
    expect(event.facts).toEqual([
      { kind: "value", label: "Reason", value: "Data Hub can't be reached." },
    ]);
    expect(error("settings_unavailable").facts).toEqual([]);
  });

  it("settings_not_recorded", () => {
    const event = error("settings_not_recorded", {
      reason: "Use at most 50 file patterns.",
    });
    expect(event.label).toBe("Settings refused");
    expect(event.tone).toBe("warning");
    expect(event.text).toBe(
      "Data Hub refused the settings on the instrument PC, so they aren't in the settings history. The watcher keeps running them. Run data-hub-watcher config edit on the PC to change them."
    );
    expect(event.facts).toEqual([
      {
        kind: "value",
        label: "Reason",
        value: "Use at most 50 file patterns.",
      },
    ]);
    expect(error("settings_not_recorded").facts).toEqual([]);
  });

  it("an error of another kind keeps the watcher's own message", () => {
    const event = error("brand_new_kind", {}, "The watcher's own words.");
    expect(event.label).toBe("Error");
    expect(event.tone).toBe("error");
    expect(event.text).toBe("The watcher's own words.");
  });

  it("an error with no message and an unknown kind reads as words, not snake_case", () => {
    expect(error("brand_new_kind").text).toBe("Brand new kind");
  });

  it("an error with no kind keeps the message", () => {
    const event = describe_("error", "Disk is full", null);
    expect(event.label).toBe("Error");
    expect(event.text).toBe("Disk is full");
  });
});

describe("describeEvent: local retention", () => {
  const inRun = {
    run_id: "run-0001",
    mode: "delete",
    dry_run: false,
    policy_version: 3,
  };
  const inDryRun = { mode: "dry_run", dry_run: true, policy_version: 3 };

  it("files that were deleted, with a link to the run", () => {
    const event = describe_("local_files_deleted", "", {
      ...inRun,
      file_count: 48,
      size_bytes: 55_727_200_665,
    });
    expect(event.label).toBe("Deleted from PC");
    expect(event.tone).toBe("success");
    expect(event.text).toBe(
      "Deleted 48 files (51.90 GB) of run run-0001 from the instrument PC"
    );
    expect(event.message).toContainEqual({ kind: "run", runId: "run-0001" });
    expect(event.facts).toEqual([
      {
        kind: "note",
        text: "A running total. The time is when it last went up.",
      },
    ]);
  });

  it("files a dry run would have deleted, over all its runs", () => {
    const event = describe_("local_files_deleted", "", {
      ...inDryRun,
      file_count: 1240,
      run_count: 52,
      size_bytes: 332_859_965_440,
    });
    expect(event.label).toBe("Dry run");
    expect(event.tone).toBe("neutral");
    expect(event.text).toBe(
      "1,240 files (310.00 GB) in 52 runs would be deleted from the instrument PC"
    );
  });

  it("one file in one run, of no size", () => {
    expect(
      describe_("local_files_deleted", "", {
        ...inDryRun,
        file_count: 1,
        run_count: 1,
        size_bytes: 0,
      }).text
    ).toBe("1 file in 1 run would be deleted from the instrument PC");
  });

  it("files of a dry run whose runs another watcher counted", () => {
    expect(
      describe_("local_files_deleted", "", {
        ...inDryRun,
        file_count: 7,
        run_count: 0,
      }).text
    ).toBe("7 files would be deleted from the instrument PC");
  });

  it("files that weren't deleted for one reason", () => {
    const event = describe_("local_files_kept", "", {
      ...inRun,
      file_count: 2,
      reasons: { locked: 2 },
      size_bytes: 2_097_152,
    });
    expect(event.label).toBe("Not deleted from PC");
    expect(event.tone).toBe("warning");
    expect(event.text).toBe(
      "Didn't delete 2 files (2.0 MB) of run run-0001 from the instrument PC: open in another program"
    );
  });

  it("files Data Hub couldn't compare with its own copy, without naming S3", () => {
    const event = describe_("local_files_kept", "", {
      ...inRun,
      file_count: 5,
      reasons: { s3_no_checksum: 2, s3_unverified: 3 },
    });
    expect(event.text).toBe(
      "Didn't delete 5 files of run run-0001 from the instrument PC: 3 Data Hub couldn't confirm its own copy, 2 without a checksum in Data Hub to compare with"
    );
  });

  it("files that weren't on the PC, when that is all of them", () => {
    const missing = (count: number, details: object) =>
      describe_("local_files_kept", "", {
        ...details,
        file_count: count,
        reasons: { not_found: count },
      });
    const inOneRun = missing(5, { ...inRun, size_bytes: 2_097_152 });
    expect(inOneRun.label).toBe("Not deleted from PC");
    expect(inOneRun.text).toBe(
      "5 files (2.0 MB) of run run-0001 weren't found on the instrument PC"
    );
    expect(inOneRun.message).toContainEqual({ kind: "run", runId: "run-0001" });
    expect(missing(1, inRun).text).toBe(
      "1 file of run run-0001 wasn't found on the instrument PC"
    );
    expect(missing(5, { ...inDryRun, run_count: 2 }).text).toBe(
      "5 files in 2 runs weren't found on the instrument PC"
    );
  });

  it("files that wouldn't be deleted, the most common reason first", () => {
    const event = describe_("local_files_kept", "", {
      ...inDryRun,
      file_count: 3003,
      reasons: { changed: 1, not_found: 3000, read_only: 2, not_a_reason: 9 },
      run_count: 4,
      size_bytes: 2_097_152,
    });
    expect(event.label).toBe("Dry run");
    expect(event.text).toBe(
      "3,003 files (2.0 MB) in 4 runs wouldn't be deleted from the instrument PC: 3,000 not found on the PC, 2 marked read-only, 1 changed since the upload"
    );
  });

  it("a change of the setting, with who made it", () => {
    const event = describe_("local_retention_changed", "", {
      reason: "admin_change",
      from: { mode: "dry_run", days: 30 },
      to: { mode: "delete", days: 1 },
      changed_by: { type: "user", id: "user-1", name: "Ada Admin" },
    });
    expect(event.label).toBe("Delete from PC setting changed");
    expect(event.text).toBe(
      "Ada Admin changed the setting from Dry run after 30 days to Delete after 1 day"
    );
  });

  it("a setting that a new watcher lowered, with why", () => {
    const event = describe_("local_retention_changed", "", {
      reason: "new_registration",
      from: { mode: "delete", days: 14 },
      to: { mode: "dry_run", days: 14 },
      changed_by: { type: "token", id: "token-1", name: "Bench 4 PC" },
    });
    expect(event.tone).toBe("warning");
    expect(event.text).toBe(
      "The setting went from Delete after 14 days to Dry run after 14 days because a new watcher registered. An admin can switch it back."
    );
    expect(event.facts).toEqual([
      { kind: "value", label: "Registered by", value: "Bench 4 PC" },
    ]);
  });

  it("a change whose details can't be read keeps the server's message", () => {
    expect(
      describe_("local_retention_changed", "The setting changed", {
        from: { mode: "purge" },
      }).text
    ).toBe("The setting changed");
  });

  it("one file Data Hub couldn't confirm by its path, and more with a few paths", () => {
    const one = error("local_file_not_confirmed", {
      run_id: "run-0001",
      file_count: 1,
      examples: ["run-0001/a.nd2"],
    });
    expect(one.tone).toBe("error");
    expect(one.text).toBe(
      "Data Hub couldn't confirm its own copy of run-0001/a.nd2, so it stays on the instrument PC"
    );
    expect(one.message).toContainEqual({
      kind: "file",
      name: "run-0001/a.nd2",
    });
    expect(one.facts[0]).toEqual({ kind: "run", runId: "run-0001" });

    const many = error("local_file_not_confirmed", {
      run_id: "run-0001",
      file_count: 1500,
      examples: ["run-0001/a.nd2", "run-0001/b.nd2"],
    });
    expect(many.text).toBe(
      "Data Hub couldn't confirm its own copies of 1,500 files of run run-0001, so they stay on the instrument PC"
    );
    expect(many.facts[0]).toEqual({
      kind: "value",
      label: "Files, such as",
      value: "run-0001/a.nd2, run-0001/b.nd2",
    });
  });

  it("deletions nobody approved", () => {
    const event = error("local_deletion_without_go", {
      run_id: "run-0001",
      file_count: 2,
      examples: ["run-0001/a.nd2", "run-0001/b.nd2"],
    });
    expect(event.tone).toBe("error");
    expect(event.text).toBe(
      "The watcher says it deleted 2 files of run run-0001 from the instrument PC, but Data Hub hadn't confirmed that it could"
    );
  });
});

describe("describeEvent: never shows a raw name", () => {
  const SNAKE_CASE = /\b[a-z]+_[a-z_]+\b/;
  const kinds = [
    "run_report_failed",
    "state_write_failed",
    "config_sync_failed",
    "stability_timeout",
    "stable_callback_failed",
    "pattern_mismatch",
    "events_dropped",
    "heartbeat_recovered",
    "upload_queue_poll_failed",
    "update_check_failed",
    "queued_file_missing",
    "upload_request_cancelled",
    "upload_retries_exhausted",
    "pending_upload_missing",
    "watch_directory_unavailable",
    "unsafe_upload_path",
    "config_revision_rejected",
    "no_settings",
    "settings_unavailable",
    "settings_not_recorded",
    "local_file_not_confirmed",
    "local_deletion_without_go",
    "upload_requests_cancelled",
    "a_kind_nobody_wrote_yet",
  ];

  it.each(kinds)("an error of kind %s with no details", (kind) => {
    const event = error(kind);
    expect(event.label).not.toMatch(SNAKE_CASE);
    expect(event.text).not.toMatch(SNAKE_CASE);
  });

  it.each(EVENT_TYPE_OPTIONS.map((option) => option.value))(
    "an event of type %s with no message or details",
    (type) => {
      const event = describe_(type, "");
      expect(event.label).not.toMatch(SNAKE_CASE);
      expect(event.text).not.toMatch(SNAKE_CASE);
      expect(event.text.length).toBeGreaterThan(0);
    }
  );
});

describe("eventTypeLabel", () => {
  it("labels every type the filter offers", () => {
    expect(EVENT_TYPE_OPTIONS.map((option) => option.value)).toEqual([
      "watcher_started",
      "watcher_stopped",
      "file_uploaded",
      "upload_failed",
      "run_reported",
      "config_synced",
      "error",
      "update_started",
      "update_succeeded",
      "update_failed",
      "upload_requests_cancelled",
      "uploads_failed",
      "local_files_deleted",
      "local_files_kept",
      "local_retention_changed",
    ]);
    // Every type the database can hold is offered.
    expect(EVENT_TYPE_OPTIONS.map((option) => option.value).sort()).toEqual(
      [...watcherEventTypeEnum.enumValues].sort()
    );
    expect(eventTypeLabel("update_succeeded")).toBe("Update finished");
  });

  it("writes an unlisted type from its name", () => {
    expect(eventTypeLabel("queue_stalled")).toBe("Queue stalled");
  });
});

describe("runIdFromS3Key", () => {
  it("reads the run between the instrument and the file", () => {
    expect(runIdFromS3Key("plate-reader-a/run-0001/a.csv")).toBe("run-0001");
  });

  it("keeps a run ID that has spaces and a dash", () => {
    expect(runIdFromS3Key("tape/2026-03-15 - 09-15-22-gDNA/a.csv")).toBe(
      "2026-03-15 - 09-15-22-gDNA"
    );
  });

  it("is null for a key that isn't <instrument>/<run>/<file>", () => {
    expect(runIdFromS3Key("a.csv")).toBeNull();
    expect(runIdFromS3Key("plate/a.csv")).toBeNull();
    expect(runIdFromS3Key(null)).toBeNull();
  });
});
