<!-- Copyright (c) 2025-2026 Withpica Ltd. All rights reserved. -->

# src/core: the code that decides every PICA call

These files make the PICA calls for registering a Set, credits, writers, Splice samples, people,
paging, stem upload, master ownership, sharing, device sign-in and import from PICA (which song,
which files, tempo and key, track names; the read-only client), plus the part and snapshot
shapes they read. None of them imports Live, Node or the Ableton SDK.

Other PICA apps reuse this folder **unchanged**, pinned to a commit of this repo, and check it
byte for byte. So:

- keep every import inside this folder relative (`./x`), and import nothing from outside it;
- anything that differs per app is a parameter with Ableton's value as the default (the device
  sign-in `client`, the share link's `appName`), never an edit in the copy.
