# Investigations

Write-ups of experiments run with data Wakewright collected. Each one
records what was tried, what worked, what did not and why, what was
changed on the devices as a result, and how to repeat or extend it.

They are records of work done outside Wakewright, not descriptions of
Wakewright's own features: the models, audio and evaluation tools they
mention live on the owner's machines and are not part of this repository.
Where an investigation publishes code, it is in that investigation's
`code/` folder as archival research code: not part of Wakewright, not
maintained and not run by CI. Numbers in them come from one household's
devices and clips, and say only what they say about that household.

| Investigation                                                           | Dates                    | Summary                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Reducing missed "Alexa" wake words](2026-12-04-alexa-recall/README.md) | 2026-12-04 to 2026-12-06 | Two rounds of work on three Kiosk Satellite tablets. Raising sensitivity helped at the cost of false wakes, and retraining from scratch did not beat it; a stock microWakeWord model fine-tuned in place is now deployed. |

## Writing one

- Put each investigation in its own folder named by its start date and
  subject, with a `README.md` that a reader starts from: the question,
  the conclusion, what is deployed now and a short results summary, then
  links to the detailed pages.
- Say what every number was measured on (which clips, which audio, which
  setting), and keep the tables that the conclusion rests on.
- Present corrected numbers as current and mention superseded ones only as
  history, saying why they changed.
- Keep it public-safe: no audio, models or datasets; no passwords,
  tokens, addresses, host names, device or profile IDs, people's names,
  clip IDs or anything about what was said in a clip.
- Publish code only in the investigation's `code/` folder, with a README
  saying what is left out and why, no dependency manifests or lockfiles,
  no machine-specific paths, and nothing copied, ported or translated from
  software whose licence does not allow it (Kiosk Satellite's included).
