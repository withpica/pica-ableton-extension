// Copyright (c) 2025-2026 Withpica Ltd. All rights reserved.

import type { ExtensionContext } from "@ableton-extensions/sdk";

type Live = ExtensionContext<"1.0.0">;

/**
 * The parts of Live the command flows (src/flows) use. extension.ts passes Live's own context,
 * which has all of these, so this narrows the type and changes nothing at run time. A test can
 * hand a flow a fake with just these members instead of needing Live.
 */
export interface Host {
  readonly environment: Pick<Live["environment"], "storageDirectory" | "tempDirectory">;
  readonly ui: Pick<Live["ui"], "showModalDialog" | "withinProgressDialog">;
  readonly application: Pick<Live["application"], "song">;
  readonly resources: Pick<Live["resources"], "importIntoProject" | "renderPreFxAudio">;
}

/** The dialogs alone: all the connect flow (src/pica/connect.ts) needs. */
export type HostUi = Pick<Host, "ui">;
