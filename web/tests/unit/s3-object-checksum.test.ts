import { NotFound, S3Client, S3ServiceException } from "@aws-sdk/client-s3";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { headObjectChecksum } from "@/lib/s3";

// `headObjectChecksum` decides whether a file may be deleted from an instrument
// PC, so what counts as "S3 has no such object" and what counts as "S3 didn't
// answer" matters.
let send: MockInstance;

beforeEach(() => {
  vi.stubEnv("LOCAL_S3_MIRROR", "");
  vi.stubEnv("INTEGRATION_TEST_S3_MIRROR", "");
  send = vi.spyOn(S3Client.prototype, "send");
});

afterEach(() => {
  send.mockRestore();
  vi.unstubAllEnvs();
});

const s3Error = (httpStatusCode: number) =>
  new S3ServiceException({
    $fault: "client",
    $metadata: { httpStatusCode },
    message: "from the test",
    name: "TestError",
  });

describe("headObjectChecksum", () => {
  it("asks for the checksum and returns it with the size", async () => {
    send.mockResolvedValue({ ChecksumCRC64NVME: "abc=", ContentLength: 5 });
    const { signal } = new AbortController();

    expect(
      await headObjectChecksum("bucket", "key", { abortSignal: signal })
    ).toEqual({ checksumCrc64nvme: "abc=", sizeBytes: 5 });

    const [command, options] = send.mock.calls[0];
    expect(command.input).toEqual({
      Bucket: "bucket",
      ChecksumMode: "ENABLED",
      Key: "key",
    });
    expect(options).toEqual({ abortSignal: signal });
  });

  it("says when the object has no checksum", async () => {
    send.mockResolvedValue({ ContentLength: 0 });
    expect(await headObjectChecksum("bucket", "key")).toEqual({
      checksumCrc64nvme: null,
      sizeBytes: 0,
    });
  });

  it.each([
    ["NotFound", new NotFound({ $metadata: {}, message: "from the test" })],
    ["a 404", s3Error(404)],
    ["a 403", s3Error(403)],
  ])("is null for %s", async (_, error) => {
    send.mockRejectedValue(error);
    expect(await headObjectChecksum("bucket", "key")).toBeNull();
  });

  it.each([
    ["a 500", s3Error(500)],
    ["a 503", s3Error(503)],
    ["a 400", s3Error(400)],
    ["a network failure", new TypeError("fetch failed")],
    ["an ended request", new DOMException("Aborted", "AbortError")],
  ])("throws for %s", async (_, error) => {
    send.mockRejectedValue(error);
    await expect(headObjectChecksum("bucket", "key")).rejects.toThrow();
  });
});
