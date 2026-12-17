import { once } from "node:events";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { Hocuspocus, MessageType, OutgoingMessage } from "@hocuspocus/server";
import type {
  beforeHandleMessagePayload,
  onAuthenticatePayload,
  onDisconnectPayload,
} from "@hocuspocus/server";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import WebSocket from "ws";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { AuthorizationFailed } from "@shared/collaboration/CloseEvents";
import { Day, Hour } from "@shared/utils/time";
import AwarenessIdentityExtension from "./AwarenessIdentityExtension";
import type { withContext } from "./types";

describe("AwarenessIdentityExtension", () => {
  const documentName = "test";

  // The extension remembers the owners of clients by the name of the document.
  let extension: AwarenessIdentityExtension;

  beforeEach(() => {
    extension = new AwarenessIdentityExtension();
  });

  interface KnownState {
    clientId: number;
    clock: number;
    state: Record<string, unknown> | null;
  }

  // Each instance runs a timer until it is destroyed.
  const awarenesses: Awareness[] = [];

  afterEach(() => {
    awarenesses.splice(0).forEach((awareness) => awareness.destroy());
  });

  const buildAwareness = (known: KnownState[]) => {
    const awareness = new Awareness(new Y.Doc());
    awarenesses.push(awareness);
    for (const { clientId, clock, state } of known) {
      if (state !== null) {
        awareness.states.set(clientId, state);
      }
      awareness.meta.set(clientId, { clock, lastUpdated: 0 });
    }
    return awareness;
  };

  // An awareness message with the given states.
  const encodeAll = (states: KnownState[]) =>
    new OutgoingMessage()
      .createAwarenessUpdateMessage(
        buildAwareness(states),
        states.map(({ clientId }) => clientId)
      )
      .toUint8Array();

  const encode = (
    clientId: number,
    state: Record<string, unknown> | null,
    clock = 1
  ) => encodeAll([{ clientId, clock, state }]);

  // The bytes of an integer, as clients encode it.
  const integer = (value: number) => {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, value);
    return Array.from(encoding.toUint8Array(encoder));
  };

  // The integer with bit 32 set as well, which a reader that keeps 32 bits
  // drops and one that does not reads as a different value.
  const wide = (value: number) => [
    0x80 | (value & 0x7f),
    0x80 | ((value >>> 7) & 0x7f),
    0x80 | ((value >>> 14) & 0x7f),
    0x80 | ((value >>> 21) & 0x7f),
    0x10 | ((value >>> 28) & 0x0f),
  ];

  // An integer below 128 padded to six bytes.
  const padded = (value: number) => [0x80 | value, 0x80, 0x80, 0x80, 0x80, 0];

  // An awareness message for one client from the bytes of its integers, with
  // its state encoded as given.
  const encodeRaw = (
    clientId: number[],
    encoded: string,
    clock: number[],
    type = integer(MessageType.Awareness)
  ) => {
    const update = encoding.createEncoder();
    encoding.writeVarUint(update, 1);
    encoding.writeUint8Array(update, new Uint8Array(clientId));
    encoding.writeUint8Array(update, new Uint8Array(clock));
    encoding.writeVarString(update, encoded);

    const message = encoding.createEncoder();
    encoding.writeUint8Array(message, new Uint8Array(type));
    encoding.writeVarUint8Array(message, encoding.toUint8Array(update));
    return encoding.toUint8Array(message);
  };

  // The part of a document the extension reads. The extension does not apply
  // messages, so the states the server holds are given.
  const buildDocument = (known: KnownState[] = []) => ({
    name: documentName,
    awareness: buildAwareness(known),
  });

  // Passes a message from a connection of the user to the extension.
  const send = (
    userId: string,
    update: Uint8Array,
    document = buildDocument(),
    socketId = userId
  ) =>
    extension.beforeHandleMessage({
      document,
      documentName,
      socketId,
      context: { user: { id: userId } },

      // Hocuspocus passes the raw websocket ArrayBuffer to the hook.
      update: update.slice().buffer,
    } as unknown as beforeHandleMessagePayload);

  // Tells the extension that a connection closed, and how many remain.
  const disconnect = (
    socketId: string,
    clientsCount: number,
    name = documentName
  ) =>
    extension.onDisconnect({
      documentName: name,
      socketId,
      clientsCount,
    } as unknown as onDisconnectPayload);

  const user1 = { user: { id: "user-1" } };
  const user2 = { user: { id: "user-2" } };

  it("should allow a state that matches the authenticated user", async () => {
    await expect(send("user-1", encode(1, user1))).resolves.toBeUndefined();
  });

  it("should allow a new client id that nobody owns yet", async () => {
    const document = buildDocument();
    await send("user-2", encode(2, user2), document);

    await expect(
      send("user-1", encode(7, user1), document)
    ).resolves.toBeUndefined();
  });

  it("should reject a state claiming another user id", async () => {
    await expect(send("user-1", encode(1, user2))).rejects.toBe(
      AuthorizationFailed
    );
  });

  it("should reject a forged state with a non-canonical message type", async () => {
    const update = encode(1, user2);
    const nonCanonical = new Uint8Array([0x81, 0x00, ...update.subarray(1)]);

    await expect(send("user-1", nonCanonical)).rejects.toBe(
      AuthorizationFailed
    );
  });

  describe("for a client id owned by another user", () => {
    let document: ReturnType<typeof buildDocument>;

    beforeEach(async () => {
      document = buildDocument();
      await send("user-2", encode(2, user2), document);
    });

    it("should reject a state with the user's own id", async () => {
      await expect(send("user-1", encode(2, user1, 2), document)).rejects.toBe(
        AuthorizationFailed
      );
    });

    it("should reject a state without a user", async () => {
      await expect(send("user-1", encode(2, {}, 2), document)).rejects.toBe(
        AuthorizationFailed
      );
    });

    it("should reject a state after the owner removed theirs", async () => {
      await send("user-2", encode(2, null, 2), document);

      await expect(send("user-1", encode(2, user1, 3), document)).rejects.toBe(
        AuthorizationFailed
      );
    });

    it("should reject a state when the first one had no user", async () => {
      await send("user-2", encode(3, {}), document);

      await expect(send("user-1", encode(3, user1, 2), document)).rejects.toBe(
        AuthorizationFailed
      );
    });

    // Clients only remove the states of others with the clock they hold.
    it("should reject a newer removal", async () => {
      await expect(send("user-1", encode(2, null, 2), document)).rejects.toBe(
        AuthorizationFailed
      );
    });

    it("should reject a newer removal that is not encoded canonically", async () => {
      await expect(
        send("user-1", encodeRaw(integer(2), " null", integer(2)), document)
      ).rejects.toBe(AuthorizationFailed);
    });

    it("should still reject a state after the document was unloaded", async () => {
      await disconnect("user-2", 0);

      await expect(
        send("user-1", encode(2, user1, 2), buildDocument())
      ).rejects.toBe(AuthorizationFailed);
    });

    describe("with the time controlled", () => {
      beforeEach(() => {
        vi.useFakeTimers();
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      // Owners are removed when a connection to any document closes.
      const sweep = () => disconnect("other", 0, "other");

      it("should allow a state a day after the document was unloaded", async () => {
        await disconnect("user-2", 0);
        vi.advanceTimersByTime(Day.ms);
        await sweep();

        await expect(
          send("user-1", encode(2, user1, 2), buildDocument())
        ).resolves.toBeUndefined();
      });

      it("should reject a state while a connection remains", async () => {
        await disconnect("user-2", 1);
        vi.advanceTimersByTime(Day.ms);
        await sweep();

        await expect(
          send("user-1", encode(2, user1, 2), document)
        ).rejects.toBe(AuthorizationFailed);
      });

      it("should reject a state when the document was loaded again in time", async () => {
        await disconnect("user-2", 0);
        vi.advanceTimersByTime(Day.ms - Hour.ms);
        const reloaded = buildDocument();
        await send("user-2", encode(2, user2, 2), reloaded);
        vi.advanceTimersByTime(2 * Hour.ms);
        await sweep();

        await expect(
          send("user-1", encode(2, user1, 3), reloaded)
        ).rejects.toBe(AuthorizationFailed);
      });
    });
  });

  // This is how clients remove the state of another client that timed out, or
  // that another tab of the same browser saw disconnect.
  it("should allow a removal with the clock the server holds for the client of another user", async () => {
    const document = buildDocument([{ clientId: 2, clock: 3, state: user2 }]);

    await expect(
      send("user-1", encode(2, null, 3), document)
    ).resolves.toBeUndefined();
  });

  it("should allow a state for a client id owned by another connection of the user", async () => {
    const document = buildDocument();
    await send("user-1", encode(1, user1), document, "a");

    await expect(
      send("user-1", encode(1, user1, 2), document, "b")
    ).resolves.toBeUndefined();
  });

  it("should allow a removal of the user's own client id", async () => {
    const document = buildDocument();
    await send("user-1", encode(1, user1), document);

    await expect(
      send("user-1", encode(1, null, 2), document)
    ).resolves.toBeUndefined();
  });

  it("should allow a removal of the user's own client id that is not encoded canonically", async () => {
    const document = buildDocument();
    await send("user-1", encode(1, user1), document);

    await expect(
      send("user-1", encodeRaw(integer(1), " null", integer(2)), document)
    ).resolves.toBeUndefined();
  });

  it("should not treat a held state without a user id as owned", async () => {
    const document = buildDocument([
      { clientId: 2, clock: 3, state: { user: { id: 5 } } },
    ]);

    await expect(
      send("user-1", encode(2, user1, 4), document)
    ).resolves.toBeUndefined();
  });

  describe("for integers that readers disagree on", () => {
    let document: ReturnType<typeof buildDocument>;

    beforeEach(async () => {
      document = buildDocument();
      await send("user-2", encode(2, user2), document);
    });

    // Read here as an unused client id, and by hocuspocus as client 2.
    it("should reject a client id with a bit above 32", async () => {
      await expect(
        send(
          "user-1",
          encodeRaw(wide(2), JSON.stringify(user1), integer(2)),
          document
        )
      ).rejects.toBe(AuthorizationFailed);
    });

    it("should reject a clock with a bit above 32", async () => {
      await expect(
        send("user-1", encodeRaw(integer(1), JSON.stringify(user1), wide(2)))
      ).rejects.toBe(AuthorizationFailed);
    });

    // Read here as another type of message, and by hocuspocus as awareness.
    it("should reject a message type with a bit above 32", async () => {
      await expect(
        send(
          "user-1",
          encodeRaw(
            integer(1),
            JSON.stringify(user2),
            integer(1),
            wide(MessageType.Awareness)
          )
        )
      ).rejects.toBe(AuthorizationFailed);
    });

    it("should reject an integer of more than five bytes", async () => {
      await expect(
        send("user-1", encodeRaw(padded(1), JSON.stringify(user1), integer(1)))
      ).rejects.toBe(AuthorizationFailed);
    });

    it("should reject the length of a state with a bit above 32", async () => {
      const state = JSON.stringify(user1);
      const update = [
        ...integer(1),
        ...integer(1),
        ...integer(1),
        ...wide(state.length),
        ...new TextEncoder().encode(state),
      ];

      await expect(
        send(
          "user-1",
          new Uint8Array([
            ...integer(MessageType.Awareness),
            ...integer(update.length),
            ...update,
          ])
        )
      ).rejects.toBe(AuthorizationFailed);
    });
  });

  describe("for a connection that sets the states of many clients", () => {
    const states = (count: number, from = 1) =>
      Array.from({ length: count }, (_, index) => ({
        clientId: from + index,
        clock: 1,
        state: user1,
      }));

    it("should allow up to 32 clients", async () => {
      await expect(
        send("user-1", encodeAll(states(32)))
      ).resolves.toBeUndefined();
    });

    it("should reject more than 32 clients in a message", async () => {
      await expect(send("user-1", encodeAll(states(33)))).rejects.toBe(
        AuthorizationFailed
      );
    });

    it("should reject more than 32 clients over several messages", async () => {
      const document = buildDocument();
      await send("user-1", encodeAll(states(32)), document);

      await expect(
        send("user-1", encodeAll(states(1, 100)), document)
      ).rejects.toBe(AuthorizationFailed);
    });

    it("should count the clients of each connection on its own", async () => {
      const document = buildDocument();
      await send("user-1", encodeAll(states(32)), document, "a");

      await expect(
        send("user-1", encodeAll(states(1, 100)), document, "b")
      ).resolves.toBeUndefined();
    });

    it("should count again once the connection closed", async () => {
      const document = buildDocument();
      await send("user-1", encodeAll(states(32)), document, "a");
      await disconnect("a", 1);

      await expect(
        send("user-1", encodeAll(states(1, 100)), document, "a")
      ).resolves.toBeUndefined();
    });
  });

  it("should not record the owners in a message that is rejected", async () => {
    const document = buildDocument();
    await expect(
      send(
        "user-1",
        encodeAll([
          { clientId: 7, clock: 1, state: user1 },
          { clientId: 1, clock: 1, state: user2 },
        ]),
        document
      )
    ).rejects.toBe(AuthorizationFailed);

    await expect(
      send("user-2", encode(7, user2), document)
    ).resolves.toBeUndefined();
  });

  // A state that was validated by another server has no recorded owner.
  it("should reject a state for a client id whose held state belongs to another user", async () => {
    const document = buildDocument([{ clientId: 2, clock: 3, state: user2 }]);

    await expect(send("user-1", encode(2, user1, 4), document)).rejects.toBe(
      AuthorizationFailed
    );
  });

  it("should reject a newer state claiming another user id", async () => {
    const document = buildDocument([{ clientId: 2, clock: 3, state: user2 }]);

    await expect(send("user-1", encode(2, user2, 4), document)).rejects.toBe(
      AuthorizationFailed
    );
  });

  describe("when a client sends back the state of another user", () => {
    it("should allow a state the server already holds", async () => {
      const document = buildDocument([{ clientId: 2, clock: 3, state: user2 }]);

      await expect(
        send("user-1", encode(2, user2, 3), document)
      ).resolves.toBeUndefined();
    });

    it("should allow a state older than the one the server holds", async () => {
      const document = buildDocument([{ clientId: 2, clock: 4, state: null }]);

      await expect(
        send("user-1", encode(2, user2, 3), document)
      ).resolves.toBeUndefined();
    });

    it("should allow a state the server no longer holds", async () => {
      const document = buildDocument([{ clientId: 2, clock: 3, state: null }]);

      await expect(
        send("user-1", encode(2, user2, 3), document)
      ).resolves.toBeUndefined();
    });

    it("should allow a removal the server already applied", async () => {
      const document = buildDocument([{ clientId: 2, clock: 3, state: null }]);

      await expect(
        send("user-1", encode(2, null, 3), document)
      ).resolves.toBeUndefined();
    });

    it("should not validate a state with the initial clock for an unknown client", async () => {
      await expect(
        send("user-1", encode(2, user2, 0))
      ).resolves.toBeUndefined();
    });
  });

  it("should ignore non-awareness messages", async () => {
    await expect(
      send("user-1", new Uint8Array([0, 0]))
    ).resolves.toBeUndefined();
  });

  describe("with connected clients", { timeout: 15000 }, () => {
    interface RelayedState {
      user?: { id?: string };
      scrollY?: number;
    }

    interface Relay {
      /** The user whose connection sent the state. */
      sender?: string;
      /** A field of the state that tells the relayed states apart. */
      scrollY?: number;
    }

    const waitOptions = { timeout: 5000 };

    let hocuspocus: Hocuspocus;
    let wss: WebSocket.Server;
    let providers: HocuspocusProvider[];
    let relays: Relay[];

    const connect = (userId: string) => {
      const closeCodes: number[] = [];
      const address = wss.address();
      if (!address || typeof address === "string") {
        throw new Error("The server is not listening on a port");
      }
      const provider = new HocuspocusProvider({
        url: `ws://127.0.0.1:${address.port}`,
        name: documentName,
        document: new Y.Doc(),
        token: userId,
        WebSocketPolyfill: WebSocket,
        broadcast: false,
        quiet: true,
        onClose: ({ event }) => closeCodes.push(event.code),
      });
      providers.push(provider);
      return { provider, closeCodes };
    };

    const stateOf = (viewer: HocuspocusProvider, subject: HocuspocusProvider) =>
      viewer.awareness.getStates().get(subject.document.clientID);

    beforeEach(async () => {
      providers = [];
      relays = [];
      hocuspocus = new Hocuspocus({
        quiet: true,
        extensions: [
          {
            // The token stands in for the user it authenticates.
            async onAuthenticate({ token }: onAuthenticatePayload) {
              return { user: { id: token } };
            },
          },
          extension,
          {
            // Runs only for messages the extension accepted, and records the
            // states in them that belong to a user other than the sender.
            async beforeHandleMessage({
              update,
              context,
            }: withContext<beforeHandleMessagePayload>) {
              const decoder = decoding.createDecoder(new Uint8Array(update));
              if (decoding.readVarUint(decoder) !== MessageType.Awareness) {
                return;
              }

              const entries = decoding.createDecoder(
                decoding.readVarUint8Array(decoder)
              );
              const count = decoding.readVarUint(entries);
              for (let i = 0; i < count; i++) {
                decoding.readVarUint(entries);
                decoding.readVarUint(entries);
                const state: RelayedState | null = JSON.parse(
                  decoding.readVarString(entries)
                );
                if (state?.user && state.user.id !== context.user?.id) {
                  relays.push({
                    sender: context.user?.id,
                    scrollY: state.scrollY,
                  });
                }
              }
            },
          },
        ],
      });
      wss = new WebSocket.Server({ port: 0, host: "127.0.0.1" });
      wss.on("connection", (socket, request) =>
        hocuspocus.handleConnection(socket, request, documentName)
      );
      await once(wss, "listening");
    });

    afterEach(async () => {
      providers.forEach((provider) => provider.destroy());
      await hocuspocus.destroy();
      wss.clients.forEach((client) => client.terminate());
      wss.close();
    });

    // Relies on the provider sending back the states it receives, as 1.1.3
    // does. A provider that does not would fail the wait for relays.
    it("should keep clients connected while they relay the states of others", async () => {
      const a = connect("user-1");
      const b = connect("user-2");
      a.provider.setAwarenessField("user", { id: "user-1" });
      b.provider.setAwarenessField("user", { id: "user-2" });

      await vi.waitFor(() => {
        expect(a.closeCodes.concat(b.closeCodes)).toEqual([]);
        expect(stateOf(a.provider, b.provider)).toBeDefined();
        expect(stateOf(b.provider, a.provider)).toBeDefined();
      }, waitOptions);

      a.provider.setAwarenessField("scrollY", 1);
      b.provider.setAwarenessField("scrollY", 2);

      // Each client has sent back the latest state of the other, and the
      // extension accepted it.
      await vi.waitFor(() => {
        expect(a.closeCodes.concat(b.closeCodes)).toEqual([]);
        expect(relays).toContainEqual({ sender: "user-1", scrollY: 2 });
        expect(relays).toContainEqual({ sender: "user-2", scrollY: 1 });
      }, waitOptions);

      expect(stateOf(a.provider, b.provider)).toMatchObject({ scrollY: 2 });
      expect(stateOf(b.provider, a.provider)).toMatchObject({ scrollY: 1 });
    });

    describe("when a client sends an entry for the client of another user", () => {
      let a: ReturnType<typeof connect>;
      let b: ReturnType<typeof connect>;

      // The clock the server holds for the client of a provider.
      const serverClock = (subject: HocuspocusProvider) =>
        hocuspocus.documents
          .get(documentName)
          ?.awareness.meta.get(subject.document.clientID)?.clock ?? 0;

      beforeEach(async () => {
        a = connect("user-1");
        b = connect("user-2");
        a.provider.setAwarenessField("user", { id: "user-1" });
        b.provider.setAwarenessField("user", { id: "user-2" });

        await vi.waitFor(() => {
          if (
            !stateOf(a.provider, b.provider) ||
            !stateOf(b.provider, a.provider)
          ) {
            throw new Error("The clients have not received each other's state");
          }
        }, waitOptions);
      });

      // Sent as is, a provider only ever sends a newer entry for itself.
      it.each([
        {
          name: "a state with its own user id",
          encoded: JSON.stringify({ user: { id: "user-1" } }),
          clientId: integer,
        },
        {
          name: "a state without a user",
          encoded: JSON.stringify({}),
          clientId: integer,
        },
        {
          name: "a removal",
          encoded: "null",
          clientId: integer,
        },
        {
          name: "a state for a client id that hocuspocus reads differently",
          encoded: JSON.stringify({ user: { id: "user-1" } }),
          clientId: wide,
        },
      ])("should close it for $name", async ({ encoded, clientId }) => {
        a.provider.webSocket?.send(
          encodeRaw(
            clientId(b.provider.document.clientID),
            encoded,
            integer(1000)
          )
        );

        await vi.waitFor(() => {
          expect(a.closeCodes).toContain(AuthorizationFailed.code);
        }, waitOptions);

        // The entry was not applied, so the other client keeps its state.
        expect(b.provider.awareness.getLocalState()).toMatchObject({
          user: { id: "user-2" },
        });
        b.provider.setAwarenessField("scrollY", 1);
        await vi.waitFor(() => {
          expect(stateOf(a.provider, b.provider)).toMatchObject({
            user: { id: "user-2" },
            scrollY: 1,
          });
        }, waitOptions);
        expect(b.closeCodes).toEqual([]);
      });

      // This is how clients remove a state that timed out. The client that
      // is still present announces itself again.
      it("should keep both connected for a removal with the clock the server holds", async () => {
        const clock = serverClock(b.provider);
        a.provider.webSocket?.send(
          encodeRaw(
            integer(b.provider.document.clientID),
            "null",
            integer(clock)
          )
        );

        await vi.waitFor(() => {
          expect(serverClock(b.provider)).toBeGreaterThan(clock);
          expect(stateOf(a.provider, b.provider)).toMatchObject({
            user: { id: "user-2" },
          });
        }, waitOptions);

        expect(a.closeCodes.concat(b.closeCodes)).toEqual([]);
      });

      it("should still close it once everyone disconnected and the document was unloaded", async () => {
        a.provider.disconnect();
        b.provider.disconnect();
        await vi.waitFor(() => {
          expect(hocuspocus.documents.has(documentName)).toBe(false);
        }, waitOptions);
        const closed = a.closeCodes.length;

        void a.provider.connect();
        await vi.waitFor(() => {
          expect(a.provider.isAuthenticated).toBe(true);
        }, waitOptions);
        a.provider.webSocket?.send(
          encodeRaw(
            integer(b.provider.document.clientID),
            JSON.stringify({ user: { id: "user-1" } }),
            integer(1000)
          )
        );

        await vi.waitFor(() => {
          expect(a.closeCodes.slice(closed)).toContain(
            AuthorizationFailed.code
          );
        }, waitOptions);
      });

      it("should close a client that hides the user id it claims behind a message type that hocuspocus reads differently", async () => {
        a.provider.webSocket?.send(
          encodeRaw(
            integer(a.provider.document.clientID),
            JSON.stringify({ user: { id: "user-2" } }),
            integer(1000),
            wide(MessageType.Awareness)
          )
        );

        await vi.waitFor(() => {
          expect(a.closeCodes).toContain(AuthorizationFailed.code);
        }, waitOptions);

        expect(stateOf(b.provider, a.provider)).toMatchObject({
          user: { id: "user-1" },
        });
      });
    });

    it("should close a client that claims another user id", async () => {
      const a = connect("user-1");
      a.provider.setAwarenessField("user", { id: "user-2" });

      await vi.waitFor(() => {
        expect(a.closeCodes).toContain(AuthorizationFailed.code);
      }, waitOptions);
    });
  });
});
