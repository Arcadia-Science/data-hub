import { DrizzleQueryError } from "drizzle-orm/errors";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addressComment, SEED_ADMIN_NAME } from "@/lib/db/seed";
import { describeError, ReseedError } from "@/scripts/reseed-staging/errors";
import { uploadExamples } from "@/scripts/reseed-staging/examples";
import { readTarget } from "@/scripts/reseed-staging/guard";

const ENV = {
  DATABASE_URL: "postgres://user:hunter2@db.example.org/staging",
  DATA_HUB_API_URL: "https://staging.example.org/api/v1",
  S3_ARCHIVES_BUCKET: "archives",
  S3_RAW_DATA_BUCKET: "raw",
};

describe("readTarget", () => {
  it("takes the app's origin from its API address", () => {
    expect(readTarget("staging", ENV)).toMatchObject({
      apiUrl: "https://staging.example.org/api/v1",
      origin: "https://staging.example.org",
    });
  });

  it.each([undefined, "", "production", "Staging"])(
    "refuses the target %j",
    (target) => {
      expect(() => readTarget(target, ENV)).toThrow("--target staging");
    }
  );

  it.each(Object.keys(ENV))("needs %s", (name) => {
    expect(() => readTarget("staging", { ...ENV, [name]: "" })).toThrow(
      `${name} is not set`
    );
  });

  it.each([
    ["https://datahub.arcadiascience.com/api/v1", "production's address"],
    ["http://staging.example.org/api/v1", "must start with https"],
    ["staging.example.org", "not a web address"],
  ])("refuses the address %s", (address, reason) => {
    expect(() =>
      readTarget("staging", { ...ENV, DATA_HUB_API_URL: address })
    ).toThrow(reason);
  });
});

describe("describeError", () => {
  it("gives a database error's code and table, and none of its values", () => {
    const cause = Object.assign(
      new Error("duplicate key: person@lab.example.org"),
      {
        code: "23505",
        detail: "Key (email)=(person@lab.example.org) already exists.",
        table: "user",
      }
    );
    const error = new DrizzleQueryError(
      'insert into "user"',
      ["person@lab.example.org"],
      cause
    );
    expect(describeError(error)).toBe("error 23505 on table user");
  });

  it("leaves out a code or table that isn't one", () => {
    expect(
      describeError({ code: "23505", table: "person@lab.example.org" })
    ).toBe("error 23505");
    expect(describeError({ code: "secret value" })).not.toContain("secret");
  });

  it("leaves out the message of an error it doesn't know", () => {
    expect(describeError(new Error("hunter2"))).not.toContain("hunter2");
    expect(describeError("hunter2")).not.toContain("hunter2");
  });

  it("prints a reseed error's own message, but not its cause", () => {
    const error = new ReseedError("No admin.", { cause: new Error("hunter2") });
    expect(describeError(error)).toBe("No admin.");
  });
});

describe("addressComment", () => {
  const alice = { id: "1", name: SEED_ADMIN_NAME };
  const someone = { id: "2", name: "Someone Else" };

  it("keeps Alice's name where she is", () => {
    const body = "@Alice can we reprocess this?";
    expect(addressComment(body, [alice])).toBe(body);
  });

  it.each([
    ["@Alice — does lane 3 look hot?", "Does lane 3 look hot?"],
    ["@Alice can we reprocess this?", "Can we reprocess this?"],
    ["Thanks @Carol — agreed.", "Thanks @Carol — agreed."],
  ])("turns %j into %j where she isn't", (body, expected) => {
    expect(addressComment(body, [someone])).toBe(expected);
  });
});

describe("uploadExamples", () => {
  const FILE = {
    contentType: "application/pdf",
    filename: "azure_cielo_qpcr_Report.pdf",
    id: 7,
    instrumentId: "azure-cielo-qpcr",
    runId: "Experiment_20260129",
  };
  const TARGET = {
    apiUrl: "https://staging.example.org/api/v1",
    rawBucket: "raw",
    token: "dhub_token",
  };
  const ANSWER = {
    already_uploaded: false,
    file_id: 7,
    s3_bucket: "raw",
    upload_url: "https://raw.s3.example.org/key?X-Amz-Signature=secret",
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function answerWith(...responses: (() => Response)[]) {
    const fetchMock = vi.fn<typeof fetch>();
    for (const response of responses) {
      fetchMock.mockImplementationOnce(() => Promise.resolve(response()));
    }
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("sends the bytes to S3, and the token only to the app", async () => {
    const fetchMock = answerWith(
      () => Response.json(ANSWER),
      () => new Response()
    );
    await uploadExamples([FILE], TARGET);
    const [ask, put] = fetchMock.mock.calls;
    expect(String(ask[0])).toBe(
      "https://staging.example.org/api/v1/instruments/azure-cielo-qpcr/runs/Experiment_20260129/request-upload-url"
    );
    expect(String(put[0])).toBe(ANSWER.upload_url);
    expect(put[1]?.method).toBe("PUT");
    expect(Buffer.from(put[1]?.body as Buffer).toString()).toMatch(/^%PDF/);
    const headers = fetchMock.mock.calls.map(([, init]) => init?.headers);
    expect(headers).toEqual([
      {
        Authorization: "Bearer dhub_token",
        "Content-Type": "application/json",
      },
      { "Content-Type": "application/pdf" },
    ]);
  });

  it("skips a file that is already there", async () => {
    const fetchMock = answerWith(() =>
      Response.json({ already_uploaded: true, file_id: 7, s3_bucket: "raw" })
    );
    await uploadExamples([FILE], TARGET);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("tries again after a server error", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const fetchMock = answerWith(
      () => new Response("", { status: 503 }),
      () => Response.json(ANSWER),
      () => new Response()
    );
    const upload = uploadExamples([FILE], TARGET);
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(5000);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
    await upload;
  });

  it.each([
    ["another file", { file_id: 8 }, "Another reseed has replaced this one"],
    ["another bucket", { s3_bucket: "other" }, "in another bucket"],
  ])("refuses an answer about %s", async (_what, change, reason) => {
    const fetchMock = answerWith(() => Response.json({ ...ANSWER, ...change }));
    await expect(uploadExamples([FILE], TARGET)).rejects.toThrow(reason);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("names the files that failed, without the signed address", async () => {
    answerWith(
      () => Response.json(ANSWER),
      () => new Response("X-Amz-Signature=secret", { status: 403 })
    );
    const error = await uploadExamples([FILE], TARGET).catch(
      (reason: unknown) => reason
    );
    expect(describeError(error)).toBe(
      "1 of 1 files did not upload:\n  azure-cielo-qpcr / Experiment_20260129 / azure_cielo_qpcr_Report.pdf: Sending the file failed: status 403"
    );
  });
});
