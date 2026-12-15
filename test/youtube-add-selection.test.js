const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { orderEntriesOldestFirst, selectChannelEntriesToAdd } = require("../lib/youtube");

function entry(videoId, title, publishedAt = null) {
  return { videoId, title, publishedAt, thumbnailUrl: "" };
}

describe("selectChannelEntriesToAdd", () => {
  it("keeps a long video that YouTube also listed as a short", () => {
    const selected = selectChannelEntriesToAdd(
      [entry("long-1", "Episode"), entry("short-1", "Clip")],
      [entry("long-1", "Episode")],
      ["short-1", "long-1"]
    );

    assert.deepEqual(
      selected.map((item) => item.videoId),
      ["long-1"]
    );
  });

  it("keeps a video that is on the uploads list and not on the shorts list", () => {
    const selected = selectChannelEntriesToAdd(
      [entry("video-1", "Story")],
      [],
      []
    );

    assert.deepEqual(
      selected.map((item) => item.videoId),
      ["video-1"]
    );
  });

  it("includes every upload when the videos tab cannot be read", () => {
    const selected = selectChannelEntriesToAdd(
      [entry("video-1", "Story"), entry("short-1", "Clip")],
      [],
      ["short-1"],
      { trustLongForm: false }
    );

    assert.deepEqual(
      selected.map((item) => item.videoId),
      ["video-1", "short-1"]
    );
  });
});

describe("orderEntriesOldestFirst", () => {
  it("puts an older video back in YouTube order when it was appended beside a newer one", () => {
    const uploads = [
      entry("new", "New", "2024-12-01T00:00:00.000Z"),
      entry("mid", "Mid", "2022-06-01T00:00:00.000Z"),
      entry("old", "Old", "2020-01-01T00:00:00.000Z"),
    ];
    const scrambled = [
      ...uploads,
      entry("between", "Between", "2023-03-01T00:00:00.000Z"),
    ];

    const ordered = orderEntriesOldestFirst(scrambled, uploads);

    assert.deepEqual(
      ordered.map((item) => item.videoId),
      ["old", "mid", "between", "new"]
    );
  });
});
