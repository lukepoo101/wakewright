# 0008 Read-only device access

- Status: accepted, amended by [0020](0020-collection-sessions.md),
  [0022](0022-rtsp-prewake-ring.md) and [0024](0024-camera-stream-resets.md)
- Date: 2026-11-17

## Context

A bad change to a voice satellite can break voice control or leak room
audio. Kiosk Satellite's API can change settings and upload models as well
as read them.

## Decision

Except as amended below, Wakewright only reads from devices: log in, read
health and settings, list wake word activations and fetch their clips. It
never calls a command that changes a device. Recommendations (sensitivity,
models) are applied by the user by hand. The fake device rejects every other
call, so a test catches an accidental write.

Amended by [0020](0020-collection-sessions.md): a collection session the
user starts may change the wake word engine, sensitivity and fine-tune for
a time limit, and always puts them back and confirms them.

Amended by [0022](0022-rtsp-prewake-ring.md): with the pre-wake ring
turned on, Wakewright also reads a device's camera stream (audio only,
over RTSPS). That is a read, but while it is connected the tablet keeps
its camera running.

Amended by [0024](0024-camera-stream-resets.md): where the owner turns it
on, Wakewright may switch a stuck camera stream off and on again.

## Consequences

No automatic deployment, canary or rollback for now. A future "Deployer"
would need a new ADR.
