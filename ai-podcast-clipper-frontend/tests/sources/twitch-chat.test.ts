import test from "node:test";
import assert from "node:assert/strict";

import {
  countChatByWindow,
  createTwitchGqlChatFetcher,
  parseTwitchChatReplay,
} from "../../src/lib/sources/index.ts";
import type { FetchLike } from "../../src/lib/sources/index.ts";

const REPLAY = {
  comments: [
    { content_offset_seconds: 10.5, message: { body: "first" } },
    { content_offset_seconds: 0, message: { body: "at the start" } },
    {
      content_offset_seconds: 3_599.9,
      message: { body: "just before the hour" },
    },
    { content_offset_seconds: 3_600, message: { body: "exactly on the hour" } },
    { content_offset_seconds: "42", message: { body: "wrong type" } },
    { content_offset_seconds: -1, message: { body: "negative" } },
    { content_offset_seconds: Number.NaN, message: { body: "not finite" } },
    null,
    "not a comment",
  ],
};

test("a replay parses from either the documented shape or a bare array", () => {
  assert.deepEqual(parseTwitchChatReplay(REPLAY), [0, 10.5, 3_599.9, 3_600]);
  assert.deepEqual(
    parseTwitchChatReplay(REPLAY.comments),
    [0, 10.5, 3_599.9, 3_600],
  );
});

test("a malformed payload is null, but an empty chat is a silent zero", () => {
  assert.equal(parseTwitchChatReplay(null), null);
  assert.equal(parseTwitchChatReplay("nope"), null);
  assert.equal(parseTwitchChatReplay({}), null);
  assert.equal(parseTwitchChatReplay({ comments: "nope" }), null);
  assert.deepEqual(parseTwitchChatReplay({ comments: [] }), []);
});

test("messages are counted into half-open windows", () => {
  const counts = countChatByWindow(REPLAY, [
    { startSec: 0, endSec: 60 },
    { startSec: 60, endSec: 3_600 },
    { startSec: 3_600, endSec: 7_200 },
  ]);

  // 0 and 10.5 in the first; 3599.9 in the second; 3600 belongs to the third.
  assert.deepEqual(counts, [2, 1, 1]);
});

test("overlapping chunk windows both see the same message", () => {
  const counts = countChatByWindow(
    { comments: [{ content_offset_seconds: 615 }] },
    [
      { startSec: 0, endSec: 630 },
      { startSec: 600, endSec: 1_230 },
    ],
  );
  assert.deepEqual(counts, [1, 1]);
});

test("an unusable replay returns null so chat can be skipped, not fail a chunk", () => {
  assert.equal(
    countChatByWindow({ not: "a replay" }, [{ startSec: 0, endSec: 60 }]),
    null,
  );
});

test("an invalid window is a programming error, not a silent zero", () => {
  assert.throws(
    () => countChatByWindow(REPLAY, [{ startSec: 10, endSec: 10 }]),
    RangeError,
  );
  assert.throws(
    () => countChatByWindow(REPLAY, [{ startSec: -1, endSec: 10 }]),
    RangeError,
  );
  assert.throws(
    () => countChatByWindow(REPLAY, [{ startSec: 0, endSec: Number.NaN }]),
    RangeError,
  );
});

/* ------------------------------------------------------------- GQL fetch */

const PAGE_ONE = {
  data: {
    video: {
      comments: {
        edges: [
          { node: { contentOffsetSeconds: 1 } },
          { node: { contentOffsetSeconds: 2 } },
          { node: { contentOffsetSeconds: "wrong" } },
        ],
        pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
      },
    },
  },
};

const PAGE_TWO = {
  data: {
    video: {
      comments: {
        edges: [{ node: { contentOffsetSeconds: 3 } }],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    },
  },
};

interface FetchCall {
  url: string;
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  };
}

function fakeFetch(
  pages: unknown[],
  options: {
    ok?: boolean;
    status?: number;
    throwOn?: number;
  } = {},
): { fetchImpl: FetchLike; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  let index = 0;
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const call = index;
    index += 1;
    if (options.throwOn === call) throw new Error("network down");
    if (options.ok === false) {
      return {
        ok: false,
        status: options.status ?? 500,
        json: async () => ({}),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => pages[call] ?? pages[pages.length - 1],
    };
  };
  return { fetchImpl, calls };
}

test("the GQL fetcher paginates and normalises offsets for the pure parser", async () => {
  const { fetchImpl, calls } = fakeFetch([PAGE_ONE, PAGE_TWO]);
  const fetcher = createTwitchGqlChatFetcher({
    clientId: "test-client-id",
    fetchImpl,
  });

  const raw = await fetcher.fetchReplay("123456789");
  assert.deepEqual(raw, {
    comments: [
      { content_offset_seconds: 1 },
      { content_offset_seconds: 2 },
      { content_offset_seconds: 3 },
    ],
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.url, "https://gql.twitch.tv/gql");
  assert.equal(calls[0]?.init?.headers?.["Client-ID"], "test-client-id");
  assert.equal(
    JSON.parse(calls[0]?.init?.body ?? "{}").variables.cursor,
    null,
  );
  assert.equal(
    JSON.parse(calls[1]?.init?.body ?? "{}").variables.cursor,
    "cursor-1",
  );
});

test("an unavailable replay is null, not an exception", async () => {
  for (const fetchImpl of [
    fakeFetch([PAGE_ONE], { ok: false, status: 404 }).fetchImpl,
    fakeFetch([PAGE_ONE], { throwOn: 0 }).fetchImpl,
    fakeFetch([{ data: { video: null } }]).fetchImpl,
    fakeFetch([{ data: { video: { comments: null } } }]).fetchImpl,
    fakeFetch([{ errors: [{ message: "nope" }] }]).fetchImpl,
  ]) {
    const fetcher = createTwitchGqlChatFetcher({
      clientId: "test-client-id",
      fetchImpl,
    });
    assert.equal(await fetcher.fetchReplay("123456789"), null);
  }
});

test("an invalid VOD id is null without a request", async () => {
  const { fetchImpl, calls } = fakeFetch([PAGE_ONE]);
  const fetcher = createTwitchGqlChatFetcher({
    clientId: "test-client-id",
    fetchImpl,
  });
  assert.equal(await fetcher.fetchReplay("not-a-vod"), null);
  assert.equal(calls.length, 0);
});

test("the GQL fetcher needs a client id and honours the comment cap", async () => {
  assert.throws(
    () =>
      createTwitchGqlChatFetcher({
        clientId: "  ",
        fetchImpl: fakeFetch([PAGE_ONE]).fetchImpl,
      }),
    /client id/,
  );

  const { fetchImpl } = fakeFetch([PAGE_ONE, PAGE_TWO]);
  const capped = createTwitchGqlChatFetcher({
    clientId: "test-client-id",
    fetchImpl,
    maxComments: 2,
  });
  const raw = (await capped.fetchReplay("123456789")) as {
    comments: unknown[];
  };
  assert.equal(raw.comments.length, 2);
});

test("the client id is trimmed before it is sent", async () => {
  const { fetchImpl, calls } = fakeFetch([PAGE_TWO]);
  const fetcher = createTwitchGqlChatFetcher({
    clientId: "  test-client-id  ",
    fetchImpl,
  });

  await fetcher.fetchReplay("123456789");
  assert.equal(calls[0]?.init?.headers?.["Client-ID"], "test-client-id");
});

test("a rate-limited request is unavailable chat, not a retry loop", async () => {
  const { fetchImpl, calls } = fakeFetch([PAGE_ONE], {
    ok: false,
    status: 429,
  });
  const fetcher = createTwitchGqlChatFetcher({
    clientId: "test-client-id",
    fetchImpl,
  });

  assert.equal(await fetcher.fetchReplay("123456789"), null);
  // Chat is optional: one refusal is enough, and the scan must not stall on it.
  assert.equal(calls.length, 1);
});

test("a request that outlives the timeout aborts and returns null", async () => {
  let aborted = false;
  const fetchImpl: FetchLike = (_url, init) =>
    new Promise<never>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      });
    });
  const fetcher = createTwitchGqlChatFetcher({
    clientId: "test-client-id",
    fetchImpl,
    timeoutMs: 10,
  });

  assert.equal(await fetcher.fetchReplay("123456789"), null);
  assert.equal(aborted, true);
});

test("a page that promises more but gives no cursor stops cleanly", async () => {
  const page = {
    data: {
      video: {
        comments: {
          edges: [{ node: { contentOffsetSeconds: 7 } }],
          pageInfo: { hasNextPage: true, endCursor: null },
        },
      },
    },
  };
  const { fetchImpl, calls } = fakeFetch([page]);
  const fetcher = createTwitchGqlChatFetcher({
    clientId: "test-client-id",
    fetchImpl,
  });

  assert.deepEqual(await fetcher.fetchReplay("123456789"), {
    comments: [{ content_offset_seconds: 7 }],
  });
  // Without a cursor there is nothing to ask for next; do not re-request page 1.
  assert.equal(calls.length, 1);
});

test("maxPages bounds a cursor that never advances", async () => {
  const page = {
    data: {
      video: {
        comments: {
          edges: [{ node: { contentOffsetSeconds: 5 } }],
          pageInfo: { hasNextPage: true, endCursor: "same-cursor" },
        },
      },
    },
  };
  const { fetchImpl, calls } = fakeFetch([page]);
  const fetcher = createTwitchGqlChatFetcher({
    clientId: "test-client-id",
    fetchImpl,
    maxPages: 3,
  });

  const raw = (await fetcher.fetchReplay("123456789")) as {
    comments: unknown[];
  };
  assert.equal(raw.comments.length, 3);
  assert.equal(calls.length, 3);
  assert.equal(
    JSON.parse(calls[1]?.init?.body ?? "{}").variables.cursor,
    "same-cursor",
  );
});

test("a body that is not JSON is null, not a parse crash", async () => {
  const fetchImpl: FetchLike = async () => ({
    ok: true,
    status: 200,
    json: async () => {
      throw new SyntaxError("not json");
    },
  });
  const fetcher = createTwitchGqlChatFetcher({
    clientId: "test-client-id",
    fetchImpl,
  });

  assert.equal(await fetcher.fetchReplay("123456789"), null);
});
