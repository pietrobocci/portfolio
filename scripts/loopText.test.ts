// Tests for what the loop is allowed to publish.
//
// This is the security-relevant corner of the loop: the text being escaped
// here came from public RPC servers, or from a model that was fed what those
// servers said. None of it has been read by a human when it lands in a GitHub
// comment.

import { describe, expect, it } from "vitest";

import {
  MAX_DIAGNOSIS,
  MAX_FIELD,
  cell,
  clip,
  defuseMentions,
  neutralise,
} from "./loopText";

describe("clip", () => {
  it("flattens a multi-line error to one line", () => {
    expect(clip("first\n  second\tthird")).toBe("first second third");
  });

  it("bounds a server that answers with a wall of text", () => {
    expect(clip("x".repeat(5_000))).toHaveLength(MAX_FIELD);
  });

  it("survives a missing field", () => {
    expect(clip(undefined)).toBe("");
    expect(clip(null)).toBe("");
  });
});

describe("cell", () => {
  it("keeps a pipe from splitting the table row", () => {
    expect(cell("rejected | retry later")).toBe("rejected &#124; retry later");
  });
});

describe("neutralise", () => {
  // The one that would reach real people. A bare @name in a GitHub comment
  // notifies whoever owns that login, and nothing in this loop has been read
  // by a human before it is posted.
  it("defuses a mention without making it unreadable", () => {
    const out = neutralise("Ask @octocat about it.");
    expect(out).not.toMatch(/@octocat/);
    expect(out).toContain("@​octocat");
  });

  it("defuses every mention, not just the first", () => {
    const out = neutralise("@one and @two and @three");
    expect(out.match(/@​/g)).toHaveLength(3);
  });

  it("leaves an email-looking address alone enough to read", () => {
    expect(neutralise("see docs")).toBe("> see docs");
  });

  it("keeps an HTML comment from hiding part of the body", () => {
    expect(neutralise("before <!-- hidden --> after")).toContain("&lt;!--");
  });

  it("quotes every line, so a fence cannot break out", () => {
    const out = neutralise("one\n```\ntwo");
    for (const line of out.split("\n")) expect(line.startsWith(">")).toBe(true);
  });

  it("bounds a runaway response", () => {
    const out = neutralise("y".repeat(5_000));
    expect(out.length).toBeLessThanOrEqual(MAX_DIAGNOSIS + 2);
  });
});

describe("defuseMentions", () => {
  it("is safe to apply twice, so every step that posts can do it", () => {
    const once = defuseMentions("ping @octocat");
    expect(defuseMentions(once)).toBe(once);
  });
});
