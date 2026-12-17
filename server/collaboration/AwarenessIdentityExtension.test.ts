import { once } from "node:events";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { Hocuspocus, MessageType, OutgoingMessage } from "@hocuspocus/server";
import type {
  beforeHandleMessagePayload,
  onAuthenticatePayload,
} from "@hocuspocus/server";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import WebSocket from "ws";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { AuthorizationFailed } from "@shared/collaboration/CloseEvents";
import AwarenessIdentityExtension from "./AwarenessIdentityExtension";
import type { withContext } from "./types";

describe("AwarenessIdentityExtension", () => {
  const extension = new AwarenessIdentityExtension();
  const documentName = "test";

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

  const encode = (
    clientId: number,
    state: Record<string, unknown> | null,
    clock = 1
  ) =>
    new OutgoingMessage()
      .createAwarenessUpdateMessage(
        buildAwareness([{ clientId, clock, state }]),
        [clientId]
      )
      .toUint8Array();

  // An awareness message for one client, with its state encoded as given.
  const encodeRaw = (clientId: number, encoded: string, clock: number) => {
    const update = encoding.createEncoder();
    encoding.writeVarUint(update, 1);
    encoding.writeVarUint(update, clientId);
    encoding.writeVarUint(update, clock);
    encoding.writeVarString(update, encoded);

    const message = encoding.createEncoder();
    encoding.writeVarUint(message, MessageType.Awareness);
    encoding.writeVarUint8Array(message, encoding.toUint8Array(update));
    return encoding.toUint8Array(message);
  };

  // Hocuspocus passes the raw websocket ArrayBuffer to the hook.
  const toArrayBuffer = (bytes: Uint8Array) => bytes.slice().buffer;

  const buildPayload = (
    socketId: string,
    userId: string,
    update: ArrayBuffer,
    connections: Array<{ socketId: string; clients: number[] }>,
    known: KnownState[] = []
  ) => {
    const document = {
      name: documentName,
      awareness: buildAwareness(known),
      connections: new Map(
        connections.map((c) => [
          c.socketId,
          { clients: new Set(c.clients), connection: { socketId: c.socketId } },
        ])
      ),
    };

    return {
      document,
      documentName,
      socketId,
      context: { user: { id: userId } },
      update,
    } as unknown as beforeHandleMessagePayload;
  };

  it("should allow a state that matches the authenticated user", async () => {
    const payload = buildPayload(
      "a",
      "user-1",
      toArrayBuffer(encode(1, { user: { id: "user-1" } })),
      [{ socketId: "a", clients: [1] }]
    );
    await expect(
      extension.beforeHandleMessage(payload)
    ).resolves.toBeUndefined();
  });

  it("should allow a new client id that nobody owns yet", async () => {
    const payload = buildPayload(
      "a",
      "user-1",
      toArrayBuffer(encode(7, { user: { id: "user-1" } })),
      [
        { socketId: "a", clients: [] },
        { socketId: "b", clients: [2] },
      ]
    );
    await expect(
      extension.beforeHandleMessage(payload)
    ).resolves.toBeUndefined();
  });

  it("should reject a state claiming another user id", async () => {
    const payload = buildPayload(
      "a",
      "user-1",
      toArrayBuffer(encode(1, { user: { id: "user-2" } })),
      [{ socketId: "a", clients: [1] }]
    );
    await expect(extension.beforeHandleMessage(payload)).rejects.toBe(
      AuthorizationFailed
    );
  });

  it("should reject an update for a client id owned by another connection", async () => {
    const payload = buildPayload(
      "a",
      "user-1",
      toArrayBuffer(encode(2, { user: { id: "user-1" } })),
      [
        { socketId: "a", clients: [1] },
        { socketId: "b", clients: [2] },
      ]
    );
    await expect(extension.beforeHandleMessage(payload)).rejects.toBe(
      AuthorizationFailed
    );
  });

  it("should allow a removal of the connection's own client id", async () => {
    const payload = buildPayload(
      "a",
      "user-1",
      toArrayBuffer(encode(1, null)),
      [
        { socketId: "a", clients: [1] },
        { socketId: "b", clients: [2] },
      ]
    );
    await expect(
      extension.beforeHandleMessage(payload)
    ).resolves.toBeUndefined();
  });

  it("should reject a removal of a client id owned by another connection", async () => {
    const payload = buildPayload(
      "a",
      "user-1",
      toArrayBuffer(encode(2, null)),
      [
        { socketId: "a", clients: [1] },
        { socketId: "b", clients: [2] },
      ]
    );
    await expect(extension.beforeHandleMessage(payload)).rejects.toBe(
      AuthorizationFailed
    );
  });

  it("should reject a forged state with a non-canonical message type", async () => {
    const update = encode(1, { user: { id: "user-2" } });
    const nonCanonical = new Uint8Array([0x81, 0x00, ...update.subarray(1)]);
    const payload = buildPayload("a", "user-1", nonCanonical.buffer, [
      { socketId: "a", clients: [1] },
    ]);
    await expect(extension.beforeHandleMessage(payload)).rejects.toBe(
      AuthorizationFailed
    );
  });

  it("should allow relaying a state the server already holds", async () => {
    const state = { user: { id: "user-2" } };
    const payload = buildPayload(
      "a",
      "user-1",
      toArrayBuffer(encode(2, state, 3)),
      [
        { socketId: "a", clients: [1] },
        { socketId: "b", clients: [2] },
      ],
      [{ clientId: 2, clock: 3, state }]
    );
    await expect(
      extension.beforeHandleMessage(payload)
    ).resolves.toBeUndefined();
  });

  it("should allow relaying a state older than the one the server holds", async () => {
    const payload = buildPayload(
      "a",
      "user-1",
      toArrayBuffer(encode(2, { user: { id: "user-2" } }, 3)),
      [{ socketId: "a", clients: [1] }],
      [{ clientId: 2, clock: 4, state: null }]
    );
    await expect(
      extension.beforeHandleMessage(payload)
    ).resolves.toBeUndefined();
  });

  it("should allow relaying a removal the server already applied", async () => {
    const payload = buildPayload(
      "a",
      "user-1",
      toArrayBuffer(encode(2, null, 3)),
      [
        { socketId: "a", clients: [1] },
        { socketId: "b", clients: [2] },
      ],
      [{ clientId: 2, clock: 3, state: null }]
    );
    await expect(
      extension.beforeHandleMessage(payload)
    ).resolves.toBeUndefined();
  });

  it("should allow relaying a state the server no longer holds", async () => {
    const payload = buildPayload(
      "a",
      "user-1",
      toArrayBuffer(encode(2, { user: { id: "user-2" } }, 3)),
      [{ socketId: "a", clients: [1] }],
      [{ clientId: 2, clock: 3, state: null }]
    );
    await expect(
      extension.beforeHandleMessage(payload)
    ).resolves.toBeUndefined();
  });

  it("should not validate a state with the initial clock for an unknown client", async () => {
    const payload = buildPayload(
      "a",
      "user-1",
      toArrayBuffer(encode(2, { user: { id: "user-2" } }, 0)),
      [{ socketId: "a", clients: [1] }]
    );
    await expect(
      extension.beforeHandleMessage(payload)
    ).resolves.toBeUndefined();
  });

  it("should reject a newer state claiming another user id", async () => {
    const payload = buildPayload(
      "a",
      "user-1",
      toArrayBuffer(encode(2, { user: { id: "user-2" } }, 4)),
      [{ socketId: "a", clients: [1] }],
      [{ clientId: 2, clock: 3, state: { user: { id: "user-2" } } }]
    );
    await expect(extension.beforeHandleMessage(payload)).rejects.toBe(
      AuthorizationFailed
    );
  });

  it("should reject a removal of a state held for a client id owned by another connection", async () => {
    const payload = buildPayload(
      "a",
      "user-1",
      toArrayBuffer(encode(2, null, 3)),
      [
        { socketId: "a", clients: [1] },
        { socketId: "b", clients: [2] },
      ],
      [{ clientId: 2, clock: 3, state: { user: { id: "user-2" } } }]
    );
    await expect(extension.beforeHandleMessage(payload)).rejects.toBe(
      AuthorizationFailed
    );
  });

  it("should reject a removal that is not encoded canonically", async () => {
    const payload = buildPayload(
      "a",
      "user-1",
      toArrayBuffer(encodeRaw(2, " null", 3)),
      [
        { socketId: "a", clients: [1] },
        { socketId: "b", clients: [2] },
      ],
      [{ clientId: 2, clock: 3, state: { user: { id: "user-2" } } }]
    );
    await expect(extension.beforeHandleMessage(payload)).rejects.toBe(
      AuthorizationFailed
    );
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

    it("should close a client that claims another user id", async () => {
      const a = connect("user-1");
      a.provider.setAwarenessField("user", { id: "user-2" });

      await vi.waitFor(() => {
        expect(a.closeCodes).toContain(AuthorizationFailed.code);
      }, waitOptions);
    });
  });

  it("should ignore non-awareness messages", async () => {
    const payload = buildPayload(
      "a",
      "user-1",
      toArrayBuffer(new Uint8Array([0, 0])),
      [{ socketId: "a", clients: [1] }]
    );
    await expect(
      extension.beforeHandleMessage(payload)
    ).resolves.toBeUndefined();
  });
});
