import type {
  Extension,
  beforeHandleMessagePayload,
  onDisconnectPayload,
} from "@hocuspocus/server";
import { MessageType } from "@hocuspocus/server";
import type { Decoder } from "lib0/decoding";
import {
  createDecoder,
  readUint8Array,
  readVarString,
  readVarUint,
} from "lib0/decoding";
import { AuthorizationFailed } from "@shared/collaboration/CloseEvents";
import { Day } from "@shared/utils/time";
import Logger from "@server/logging/Logger";
import type { withContext } from "./types";

interface AwarenessUserField {
  id?: unknown;
}

interface AwarenessState {
  user?: AwarenessUserField;
}

/** What identifies a connection in the logs. */
interface LogContext {
  documentName: string;
  socketId: string;
}

/**
 * The largest integer, and the longest encoding of one, that a message may
 * contain. Hocuspocus applies messages with a reader of its own that keeps 32
 * bits of an integer, while the reader used here keeps them all, so anything
 * larger is validated as one value and applied as another.
 */
const maxInteger = 0xffffffff;
const maxIntegerLength = 5;

/**
 * The number of clients a connection may send newer entries for. A connection
 * does so for its own client, and for those of other tabs of the same browser.
 */
const maxClientsPerConnection = 32;

/** How long the owners of clients are kept once a document is unloaded. */
const ownersRetention = Day.ms;

/**
 * Enforces that awareness updates sent by a client are valid.
 *
 * Clients control their own awareness - the raw message is inspected before it
 * is applied so a forged state is never broadcast. When a violation is detected
 * the sending connection is closed.
 *
 * An entry is only validated if it is newer than the one held for the client,
 * anything else does not set a state when the message is applied. Clients send
 * back the states of others that they received from the server, and remove the
 * states of others that timed out, neither with a newer clock.
 */
export default class AwarenessIdentityExtension implements Extension {
  async beforeHandleMessage({
    document,
    documentName,
    socketId,
    context,
    update,
  }: withContext<beforeHandleMessagePayload>) {
    const log = { documentName, socketId };

    // At runtime this is an ArrayBuffer or a Buffer, despite the Uint8Array type.
    const decoder = createDecoder(new Uint8Array(update));
    if (this.readInteger(decoder, log) !== MessageType.Awareness) {
      return;
    }

    const authUser = context.user;
    if (!authUser) {
      return;
    }

    // For performance, this is kept low-level
    const payload = createDecoder(
      readUint8Array(decoder, this.readInteger(decoder, log))
    );
    const count = this.readInteger(payload, log);
    const owners = this.getOwners(documentName);
    const clients = this.getClients(socketId);
    const claimed: number[] = [];

    for (let i = 0; i < count; i++) {
      const clientId = this.readInteger(payload, log);
      const clock = this.readInteger(payload, log);
      const encoded = this.readString(payload, log);

      const currentClock = document.awareness.meta.get(clientId)?.clock ?? 0;
      if (clock <= currentClock) {
        continue;
      }

      const owner =
        owners.get(clientId) ?? this.findHeldUserId(document, clientId);
      if (owner !== undefined && owner !== authUser.id) {
        Logger.warn("Awareness update for foreign client, closing connection", {
          ...log,
          clientId,
          authenticatedUserId: authUser.id,
        });
        throw AuthorizationFailed;
      }

      clients.add(clientId);
      if (clients.size > maxClientsPerConnection) {
        Logger.warn(
          "Awareness update for too many clients, closing connection",
          {
            ...log,
            authenticatedUserId: authUser.id,
          }
        );
        throw AuthorizationFailed;
      }

      const state: AwarenessState | null =
        encoded === "null" ? null : JSON.parse(encoded);
      if (state === null) {
        continue;
      }

      const claimedUser = state.user;
      if (claimedUser && claimedUser.id !== authUser.id) {
        Logger.warn("Awareness identity mismatch, closing connection", {
          ...log,
          clientId,
          claimedUserId: JSON.stringify(claimedUser.id),
          authenticatedUserId: authUser.id,
        });
        throw AuthorizationFailed;
      }

      claimed.push(clientId);
    }

    // Only once the whole message is accepted, as it is applied as a whole.
    for (const clientId of claimed) {
      owners.set(clientId, authUser.id);
    }
  }

  async onDisconnect({
    documentName,
    socketId,
    clientsCount,
  }: withContext<onDisconnectPayload>) {
    this.clients.delete(socketId);

    if (clientsCount > 0) {
      return;
    }

    // Set again so that the documents stay in the order they were unloaded.
    this.unloadedAt.delete(documentName);
    if (this.owners.has(documentName)) {
      this.unloadedAt.set(documentName, Date.now());
    }

    const expired = Date.now() - ownersRetention;
    for (const [name, unloadedAt] of this.unloadedAt) {
      if (unloadedAt > expired) {
        break;
      }
      this.unloadedAt.delete(name);
      this.owners.delete(name);
    }
  }

  /**
   * The user that first set a state for each client of a document, by the name
   * of the document. The clients of a user stay theirs once their state timed
   * out or was removed, and for a while after the document was unloaded, as a
   * client keeps its id for as long as its page is open.
   *
   * Hocuspocus does not record which connection a client belongs to, the
   * `clients` of `document.connections` are never filled.
   */
  private owners = new Map<string, Map<number, string>>();

  /** When each document that has owners was unloaded, oldest first. */
  private unloadedAt = new Map<string, number>();

  /** The clients each connection sent newer entries for. */
  private clients = new Map<string, Set<number>>();

  private getOwners(documentName: string): Map<number, string> {
    // A message means the document is loaded.
    this.unloadedAt.delete(documentName);

    let owners = this.owners.get(documentName);
    if (!owners) {
      owners = new Map();
      this.owners.set(documentName, owners);
    }
    return owners;
  }

  private getClients(socketId: string): Set<number> {
    let clients = this.clients.get(socketId);
    if (!clients) {
      clients = new Set();
      this.clients.set(socketId, clients);
    }
    return clients;
  }

  /**
   * The user of the state held for a client. Covers states that were validated
   * by another server and arrived here without passing this extension.
   *
   * @param document the document the client belongs to.
   * @param clientId the client to look up.
   * @returns the id of the user, if a state with one is held.
   */
  private findHeldUserId(
    document: beforeHandleMessagePayload["document"],
    clientId: number
  ): string | undefined {
    const held: AwarenessState | undefined =
      document.awareness.states.get(clientId);
    const userId = held?.user?.id;
    return typeof userId === "string" ? userId : undefined;
  }

  /**
   * Reads an integer that every reader agrees on.
   *
   * @param decoder the decoder to read from.
   * @param log the connection the message came from.
   * @returns the integer.
   * @throws if the integer is larger or longer than hocuspocus reads.
   */
  private readInteger(decoder: Decoder, log: LogContext): number {
    const start = decoder.pos;
    const value = readVarUint(decoder);

    if (value > maxInteger || decoder.pos - start > maxIntegerLength) {
      Logger.warn(
        "Message with an integer out of range, closing connection",
        log
      );
      throw AuthorizationFailed;
    }
    return value;
  }

  /**
   * Reads a string whose length every reader agrees on.
   *
   * @param decoder the decoder to read from.
   * @param log the connection the message came from.
   * @returns the string.
   * @throws if the length is larger or longer than hocuspocus reads.
   */
  private readString(decoder: Decoder, log: LogContext): string {
    const start = decoder.pos;
    this.readInteger(decoder, log);
    decoder.pos = start;
    return readVarString(decoder);
  }
}
