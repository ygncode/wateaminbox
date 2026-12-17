import { describe, expect, test } from "bun:test";
import {
  HISTORY_MEDIA_NOT_FETCHED,
  LINKED_DEVICE_DOWNLOAD_FAILED,
  linkedDeviceAttachmentState,
} from "./shadow.js";

describe("linked-device attachment mirror state", () => {
  test("downloaded media is available", () => {
    expect(
      linkedDeviceAttachmentState({
        media_url: "s3://whatsapp-media/key",
        media_download_status: "completed",
        media_download_error: null,
      }),
    ).toEqual({ status: "available", errorCode: null });
  });

  test("deferred media that was never downloaded is terminal, not pending", () => {
    for (const status of ["pending", "downloading", null]) {
      expect(
        linkedDeviceAttachmentState({
          media_url: null,
          media_download_status: status,
          media_download_error: null,
        }),
      ).toEqual({ status: "failed", errorCode: HISTORY_MEDIA_NOT_FETCHED });
    }
  });

  test("a failed download records a stable code, not the worker's text", () => {
    expect(
      linkedDeviceAttachmentState({
        media_url: null,
        media_download_status: "failed",
        media_download_error: "HTTP 404 from mmg.whatsapp.net",
      }),
    ).toEqual({ status: "failed", errorCode: LINKED_DEVICE_DOWNLOAD_FAILED });
  });
});
