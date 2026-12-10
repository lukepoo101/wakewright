import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { allowed, checkCargoLock } from "./check-licences.ts";

test("single allowed licences pass", () => {
  expect(allowed("MIT")).toBe(true);
  expect(allowed("Apache-2.0")).toBe(true);
});

test("an OR expression passes when one branch is allowed", () => {
  expect(allowed("(MIT OR GPL-3.0-only)")).toBe(true);
  expect(allowed("GPL-2.0-only OR LGPL-3.0-only")).toBe(false);
});

test("an AND expression needs every licence allowed", () => {
  expect(allowed("Apache-2.0 AND MIT")).toBe(true);
  expect(allowed("MIT AND GPL-3.0-only")).toBe(false);
});

test("copyleft, unlicensed and missing licences fail", () => {
  expect(allowed("GPL-3.0-only")).toBe(false);
  expect(allowed("UNLICENSED")).toBe(false);
  expect(allowed("SEE LICENSE IN LICENSE.md")).toBe(false);
  expect(allowed("")).toBe(false);
});

test("every crate in the AAC decoder's Cargo.lock is listed and allowed", () => {
  const lock = readFileSync(join(import.meta.dir, "../apps/parent/aac-wasm/Cargo.lock"), "utf8");
  expect(checkCargoLock(lock)).toEqual([]);
});

test("an unlisted crate, another version or another copyleft crate fails", () => {
  const crate = (name: string, version: string) =>
    `[[package]]\nname = "${name}"\nversion = "${version}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`;
  expect(checkCargoLock(crate("log", "0.4.35"))).toEqual([]);
  expect(checkCargoLock(crate("log", "0.4.36"))).toHaveLength(1);
  expect(checkCargoLock(crate("gpl-thing", "1.0.0"))).toHaveLength(1);
  // The crate being built has no source and is not checked.
  expect(checkCargoLock('[[package]]\nname = "wakewright_aac"\nversion = "0.1.0"\n')).toEqual([]);
});
