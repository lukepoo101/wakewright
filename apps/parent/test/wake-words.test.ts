import { describe, expect, test } from "bun:test";
import { coversWakeWord, normaliseWakeWord } from "../src/wake-words.ts";

describe("wake word names", () => {
  // The first four are the worker's own cases (tests/test_judges.py).
  test.each([
    ["Alexa", "alexa"],
    ["hey_jarvis", "hey jarvis"],
    ["Hey  Jarvis!", "hey jarvis"],
    ["", ""],
    ["Alexa +", "alexa"],
    ["Alexa .", "alexa"],
    [" (alexa) ", "alexa"],
    ["Alexa 2", "alexa 2"],
    ["+ .", ""],
  ])("%p is compared as %p", (raw, normal) => {
    expect(normaliseWakeWord(raw)).toBe(normal);
  });

  test("a type covers a name whatever its case, punctuation and spacing", () => {
    const offered = ["alexa", "hey jarvis", "hey_jarvis"];
    for (const name of ["alexa", "ALEXA", "Alexa +", "Alexa .", "hey_jarvis", "Hey-Jarvis"]) {
      expect(coversWakeWord(offered, name)).toBe(true);
    }
  });

  test("a different name is still not covered", () => {
    const offered = ["alexa", "hey_jarvis"];
    for (const name of ["Alexa 2", "Alexandra", "hey", "heyjarvis", "éalexa", "Алекса", "+", ""]) {
      expect(coversWakeWord(offered, name)).toBe(false);
    }
  });

  test("a type for any wake word covers every name", () => {
    for (const name of ["alexa", "Alexa +", "+", ""]) expect(coversWakeWord(null, name)).toBe(true);
  });

  test("a name with no letters or digits only matches itself", () => {
    expect(coversWakeWord(["+"], "+")).toBe(true);
    expect(coversWakeWord(["+"], ".")).toBe(false);
  });
});
