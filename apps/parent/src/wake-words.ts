// Which wake word models cover a clip. A device names the model that fired,
// not the words: one phrase arrives as "alexa", "Alexa +" or "hey_jarvis",
// depending on the model file. So names are compared by their letters and
// digits, with case, punctuation and spacing left out.

/**
 * "Alexa +", "Alexa ." and "alexa" all become "alexa"; "Hey_Jarvis!" becomes
 * "hey jarvis". The worker picks its model with the same rule
 * (`normalise_wake_word`), except that it also drops accented and non-Latin
 * letters. They are kept here, so a name with one is never taken for the
 * shorter name without it.
 */
export function normaliseWakeWord(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
}

/**
 * Whether a judge type that offers `offered` (null: any wake word) covers a
 * clip whose wake word is `name`. A name with no letters or digits only
 * matches itself.
 */
export function coversWakeWord(offered: readonly string[] | null, name: string): boolean {
  if (offered === null) return true;
  const lower = name.toLowerCase();
  const normal = normaliseWakeWord(name);
  return offered.some(
    (o) => o.toLowerCase() === lower || (normal !== "" && normaliseWakeWord(o) === normal),
  );
}
