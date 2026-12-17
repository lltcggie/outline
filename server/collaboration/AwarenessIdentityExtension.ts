import type { Extension, beforeHandleMessagePayload } from "@hocuspocus/server";
import { MessageType } from "@hocuspocus/server";
import {
  createDecoder,
  readVarString,
  readVarUint,
  readVarUint8Array,
} from "lib0/decoding";
import type { Awareness } from "y-protocols/awareness";
import { AuthorizationFailed } from "@shared/collaboration/CloseEvents";
import Logger from "@server/logging/Logger";
import type { withContext } from "./types";

interface AwarenessUserField {
  id?: unknown;
}

interface AwarenessState {
  user?: AwarenessUserField;
}

/**
 * Enforces that awareness updates sent by a client are valid.
 *
 * Clients control their own awareness - the raw message is inspected before it
 * is applied so a forged state is never broadcast. When a violation is detected
 * the sending connection is closed.
 *
 * Clients also send back the states of others that they received from the
 * server. These are not newer than the states held here, so they are discarded
 * when the message is applied and are not validated.
 */
export default class AwarenessIdentityExtension implements Extension {
  async beforeHandleMessage({
    document,
    documentName,
    socketId,
    context,
    update,
  }: withContext<beforeHandleMessagePayload>) {
    // At runtime this is an ArrayBuffer or a Buffer, despite the Uint8Array type.
    const decoder = createDecoder(new Uint8Array(update));
    if (readVarUint(decoder) !== MessageType.Awareness) {
      return;
    }

    const authUser = context.user;
    if (!authUser) {
      return;
    }

    // For performance, this is kept low-level
    const payload = createDecoder(readVarUint8Array(decoder));
    const count = readVarUint(payload);

    for (let i = 0; i < count; i++) {
      const clientId = readVarUint(payload);
      const clock = readVarUint(payload);
      const encoded = readVarString(payload);

      if (this.isDiscarded(document.awareness, clientId, clock, encoded)) {
        continue;
      }

      const owner = this.findClientOwner(document, clientId);
      if (owner !== undefined && owner !== socketId) {
        Logger.warn("Awareness update for foreign client, closing connection", {
          documentName,
          socketId,
          clientId,
          authenticatedUserId: authUser.id,
        });
        throw AuthorizationFailed;
      }

      if (encoded === "null") {
        continue;
      }

      const state: AwarenessState | null = JSON.parse(encoded);
      const claimedUser = state?.user;
      if (!claimedUser || claimedUser.id === authUser.id) {
        continue;
      }

      Logger.warn("Awareness identity mismatch, closing connection", {
        documentName,
        socketId,
        clientId,
        claimedUserId: JSON.stringify(claimedUser.id),
        authenticatedUserId: authUser.id,
      });
      throw AuthorizationFailed;
    }
  }

  /**
   * Whether an entry of an awareness update is discarded when it is applied,
   * because the state held for the client is at least as recent. Mirrors the
   * condition in `applyAwarenessUpdate` of y-protocols.
   *
   * @param awareness the awareness of the document on the server.
   * @param clientId the client the entry is for.
   * @param clock the clock of the entry.
   * @param encoded the JSON encoded state of the entry.
   * @returns true if applying the entry changes nothing.
   */
  private isDiscarded(
    awareness: Awareness,
    clientId: number,
    clock: number,
    encoded: string
  ): boolean {
    const currentClock = awareness.meta.get(clientId)?.clock ?? 0;
    if (currentClock < clock) {
      return false;
    }

    // A removal with the current clock still removes a state that is held.
    return !(
      currentClock === clock &&
      awareness.states.has(clientId) &&
      JSON.parse(encoded) === null
    );
  }

  private findClientOwner(
    document: beforeHandleMessagePayload["document"],
    clientId: number
  ): string | undefined {
    for (const entry of document.connections.values()) {
      if (entry.clients.has(clientId)) {
        return entry.connection.socketId;
      }
    }
    return undefined;
  }
}
