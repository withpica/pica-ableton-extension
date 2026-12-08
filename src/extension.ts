// Copyright (c) 2024-2026 Withpica Ltd. All rights reserved.

import { ConsentDeclinedError } from "./pica/consent";
import { initialize, type ActivationContext } from "@ableton-extensions/sdk";
import { importErrorMessage } from "./pica/importFromPica";
import { runAccount } from "./flows/account";
import { showError } from "./flows/common";
import { runImport } from "./flows/import";
import { runRegister } from "./flows/register";
import { runSendStemsStandalone, runDeliverStandalone } from "./flows/standalone";

export function activate(activation: ActivationContext): void {
  // Capture the host API version from the ActivationContext before initialize consumes it.
  const hostApiVersion: string = activation.hostApiVersion;

  const context = initialize(activation, "1.0.0");
  const COMMAND_ID = "pica.registerSet";

  context.commands.registerCommand(COMMAND_ID, () => {
    // Fire and forget; all surfaced state goes through dialogs.
    void runRegister(context, hostApiVersion).catch((e) => {
      if (e instanceof ConsentDeclinedError) return; // nothing sent, by the person's choice
      void showError(context, e instanceof Error ? e.message : String(e));
    });
  });

  // No global scope exists — offer the action by right-clicking a track.
  void context.ui.registerContextMenuAction("AudioTrack", "Register set in PICA", COMMAND_ID);
  void context.ui.registerContextMenuAction("MidiTrack", "Register set in PICA", COMMAND_ID);

  // Standalone "Send stems to PICA": resolve an already-registered work by title,
  // then run the render/upload loop against its master recording.
  const SEND_STEMS_ID = "pica.sendStems";
  context.commands.registerCommand(SEND_STEMS_ID, () => {
    void runSendStemsStandalone(context, hostApiVersion).catch((e) => {
      if (e instanceof ConsentDeclinedError) return; // nothing sent, by the person's choice
      void showError(context, e instanceof Error ? e.message : String(e));
    });
  });
  void context.ui.registerContextMenuAction("AudioTrack", "Log stems in pica", SEND_STEMS_ID);
  void context.ui.registerContextMenuAction("MidiTrack", "Log stems in pica", SEND_STEMS_ID);

  const DELIVER_ID = "pica.deliver";
  context.commands.registerCommand(DELIVER_ID, () => {
    void runDeliverStandalone(context, hostApiVersion).catch((e) => {
      if (e instanceof ConsentDeclinedError) return; // nothing sent, by the person's choice
      void showError(context, e instanceof Error ? e.message : String(e));
    });
  });
  void context.ui.registerContextMenuAction("AudioTrack", "Share with… (PICA)", DELIVER_ID);
  void context.ui.registerContextMenuAction("MidiTrack", "Share with… (PICA)", DELIVER_ID);

  // Import from PICA: bring a song's stems from the catalogue into this Set.
  // Read-only on PICA (src/pica/importFromPica.ts READ_ONLY_TOOLS).
  const IMPORT_ID = "pica.import";
  context.commands.registerCommand(IMPORT_ID, () => {
    void runImport(context).catch((e) => {
      console.error("[pica import]", e);
      void showError(context, importErrorMessage(e instanceof Error ? e.message : String(e)));
    });
  });
  void context.ui.registerContextMenuAction("AudioTrack", "Import from PICA…", IMPORT_ID);
  void context.ui.registerContextMenuAction("MidiTrack", "Import from PICA…", IMPORT_ID);

  // ADR-259: the deliberate route to "who am I connected as", and the only way
  // to change account or sign out without editing the filesystem. Until this
  // existed the connect flow could ONLY be reached by having no key or by a
  // 401 / insufficient scope, so a user validly connected to the WRONG account
  // had no route to it at all.
  const ACCOUNT_ID = "pica.account";
  context.commands.registerCommand(ACCOUNT_ID, () => {
    void runAccount(context).catch((e) => {
      void showError(context, e instanceof Error ? e.message : String(e));
    });
  });
  void context.ui.registerContextMenuAction("AudioTrack", "PICA account…", ACCOUNT_ID);
  void context.ui.registerContextMenuAction("MidiTrack", "PICA account…", ACCOUNT_ID);
}
