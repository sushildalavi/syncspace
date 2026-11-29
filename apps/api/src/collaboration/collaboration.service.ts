import { ForbiddenException, Inject, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { and, eq, gt, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { WebSocket } from "ws";
import * as Y from "yjs";
import {
  CLOSE_CODES,
  COLLAB_LIMITS,
  CollaborationUpdateSchema,
  PresenceUpdateSchema,
  presenceColorFor,
  roleCan,
  type WorkspaceRole
} from "@syncspace/contracts";
import { AccessService } from "../access/access.service.js";
import { AUTH } from "../auth/auth.constants.js";
import type { Auth } from "../auth/auth.factory.js";
import { resolveSession } from "../auth/session.guard.js";
import { DB, type Db } from "../db/database.module.js";
import { document as documentTable, session as sessionTable } from "../db/schema.js";
import { DocumentsService } from "../documents/documents.service.js";
import { RealtimeBus, SERVER_CONNECTION, type BusEnvelope } from "../realtime/realtimeBus.service.js";
import { APP_ENV, type AppEnv } from "../common/appEnv.js";

type Connection = {
  id: string;
  socket: WebSocket;
  userId: string;
  userName: string;
  sessionId: string;
  workspaceId: string;
  documentId: string;
  clientId: string;
  role: WorkspaceRole;
  color: string;
  windowStart: number;
  windowCount: number;
  resyncing: boolean;
};

const PRESENCE_TTL_MS = 45_000;
const REVALIDATE_EVERY_MS = 15_000;
/** How often every open document tells its clients the latest persisted version, so a client that missed bus events notices. */
const SYNC_CHECK_EVERY_MS = 10_000;

@Injectable()
export class CollaborationService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CollaborationService.name);
  private readonly byDocument = new Map<string, Set<Connection>>();
  private readonly bySocket = new Map<WebSocket, Connection>();
  private unsubscribe?: () => void;
  private timer?: NodeJS.Timeout;
  private syncTimer?: NodeJS.Timeout;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(AUTH) private readonly auth: Auth,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(DocumentsService) private readonly documents: DocumentsService,
    @Inject(RealtimeBus) private readonly bus: RealtimeBus,
    @Inject(APP_ENV) private readonly env: Pick<AppEnv, "WEB_ORIGIN">
  ) {}

  onModuleInit(): void {
    this.unsubscribe = this.bus.subscribe((envelope) => this.onBusEvent(envelope));
    this.timer = setInterval(() => void this.revalidate().catch((error) => this.logger.warn(String(error))), REVALIDATE_EVERY_MS);
    this.timer.unref();
    this.syncTimer = setInterval(() => void this.broadcastSyncChecks().catch((error) => this.logger.warn(String(error))), SYNC_CHECK_EVERY_MS);
    this.syncTimer.unref();
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
    clearInterval(this.timer);
    clearInterval(this.syncTimer);
    for (const connection of this.bySocket.values()) {
      connection.socket.close(1001, "Server shutting down");
    }
  }

  /* ---------------- connection lifecycle ---------------- */

  async handleConnection(socket: WebSocket, request: IncomingMessage): Promise<void> {
    // Register listeners immediately so nothing sent during async auth is lost.
    const queued: string[] = [];
    let ready: Connection | null = null;
    let queuedBytes = 0;
    socket.on("message", (data) => {
      const text = data.toString();
      if (ready) {
        void this.onMessage(ready, text);
        return;
      }
      // Nobody has proved who they are yet, so what is held for them is limited.
      queuedBytes += text.length;
      if (queued.length >= COLLAB_LIMITS.maxMessagesPerSecond || queuedBytes > COLLAB_LIMITS.maxMessageBytes) {
        queued.length = 0;
        socket.close(CLOSE_CODES.rateLimited, "Too many messages");
        return;
      }
      queued.push(text);
    });
    socket.on("close", () => this.drop(socket));
    socket.on("error", () => this.drop(socket));

    const connection = await this.authenticate(socket, request);
    if (!connection || socket.readyState !== WebSocket.OPEN) {
      return;
    }
    ready = connection;
    this.bySocket.set(socket, connection);
    const set = this.byDocument.get(connection.documentId) ?? new Set<Connection>();
    set.add(connection);
    this.byDocument.set(connection.documentId, set);

    // Subscribed first, then state is loaded, so no update can fall into the gap. Yjs merges duplicates.
    await this.sendState(connection);
    this.send(connection, { type: "presence.sync", payload: { states: await this.readPresence(connection.documentId, connection.id) } });
    for (const text of queued.splice(0)) {
      void this.onMessage(connection, text);
    }
  }

  private async sendState(connection: Connection): Promise<void> {
    const state = await this.documents.loadState(connection.documentId);
    this.send(connection, {
      type: "document.snapshot",
      payload: {
        documentId: connection.documentId,
        version: state.version,
        snapshot: Buffer.from(state.update).toString("base64"),
        role: connection.role,
        connectionId: connection.id
      }
    });
  }

  /**
   * The Redis stream is best-effort fan-out. If an instance's events are lost (Redis restarted or partitioned) its
   * sockets would otherwise stay silently behind. Versions are gap-free, so telling clients the latest one lets them
   * notice and ask for a resync.
   */
  async broadcastSyncChecks(): Promise<void> {
    const ids = [...this.byDocument.keys()];
    if (ids.length === 0) {
      return;
    }
    const rows = await this.db.select({ id: documentTable.id, version: documentTable.currentVersion }).from(documentTable).where(inArray(documentTable.id, ids));
    for (const row of rows) {
      this.broadcastLocal(row.id, { type: "sync.check", payload: { documentId: row.id, version: row.version } });
    }
  }

  private async authenticate(socket: WebSocket, request: IncomingMessage): Promise<Connection | null> {
    // Cookie auth means browsers attach credentials to any origin's socket. Check the Origin ourselves.
    const origin = request.headers.origin;
    if (!origin || new URL(this.env.WEB_ORIGIN).origin !== origin) {
      socket.close(CLOSE_CODES.forbidden, "Origin not allowed");
      return null;
    }
    const url = new URL(request.url ?? "/", "http://localhost");
    const documentId = url.searchParams.get("documentId") ?? "";
    const clientId = (url.searchParams.get("clientId") ?? randomUUID()).slice(0, 64);

    // "Couldn't check" must never be reported as "signed out": clients give up on that, but retry this.
    const session = await resolveSession(this.auth, request.headers).catch((error) => {
      this.logger.warn(`session check failed: ${String(error)}`);
      return undefined;
    });
    if (session === undefined) {
      socket.close(CLOSE_CODES.tryAgain, "Try again shortly");
      return null;
    }
    if (!session) {
      socket.close(CLOSE_CODES.unauthenticated, "Sign in to collaborate");
      return null;
    }
    try {
      const { document, role } = await this.access.requireDocument(documentId, session.user.id, "document.read");
      return {
        id: randomUUID(),
        socket,
        userId: session.user.id,
        userName: session.user.name,
        sessionId: session.sessionId,
        workspaceId: document.workspaceId,
        documentId,
        clientId,
        role,
        color: presenceColorFor(session.user.id),
        windowStart: Date.now(),
        windowCount: 0,
        resyncing: false
      };
    } catch (error) {
      if (error instanceof NotFoundException || error instanceof ForbiddenException) {
        socket.close(CLOSE_CODES.notFound, "Document not found or access denied");
      } else {
        this.logger.warn(`access check failed: ${String(error)}`);
        socket.close(CLOSE_CODES.tryAgain, "Try again shortly");
      }
      return null;
    }
  }

  private drop(socket: WebSocket): void {
    const connection = this.bySocket.get(socket);
    if (!connection) {
      return;
    }
    this.bySocket.delete(socket);
    const set = this.byDocument.get(connection.documentId);
    set?.delete(connection);
    if (set?.size === 0) {
      this.byDocument.delete(connection.documentId);
    }
    void this.bus.redis.hdel(this.presenceKey(connection.documentId), connection.id).catch(() => undefined);
    this.broadcastLocal(connection.documentId, { type: "presence.leave", payload: { connectionId: connection.id } });
    void this.bus
      .publish({ type: "presence.leave", documentId: connection.documentId, connectionId: connection.id })
      .catch(() => undefined);
  }

  /* ---------------- inbound messages ---------------- */

  async onMessage(connection: Connection, raw: string): Promise<void> {
    if (connection.socket.readyState !== WebSocket.OPEN) {
      return;
    }
    if (!this.withinRateLimit(connection)) {
      connection.socket.close(CLOSE_CODES.rateLimited, "Too many messages");
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.send(connection, { type: "error", message: "Invalid JSON payload" });
      return;
    }
    if (typeof parsed !== "object" || parsed === null || typeof (parsed as { type?: unknown }).type !== "string") {
      this.send(connection, { type: "error", message: "Invalid message envelope" });
      return;
    }
    const { type, payload } = parsed as { type: string; payload?: unknown };
    try {
      if (type === "document.update") {
        await this.onDocumentUpdate(connection, payload);
      } else if (type === "presence.update") {
        await this.onPresenceUpdate(connection, payload);
      } else if (type === "sync.request") {
        await this.onSyncRequest(connection);
      }
    } catch (error) {
      this.logger.error(`message handling failed: ${String(error)}`);
      if (type === "document.update") {
        // The update may not be saved, and later ones can depend on it. Closing makes the client resend
        // everything unacknowledged once it reconnects. Carrying on would leave a hole in the document.
        if (error instanceof NotFoundException) {
          this.revoke(connection, CLOSE_CODES.notFound, "This document was deleted");
        } else {
          connection.socket.close(CLOSE_CODES.tryAgain, "Couldn't save, try again shortly");
          this.drop(connection.socket);
        }
        return;
      }
      this.send(connection, { type: "error", message: "Something went wrong handling that message" });
    }
  }

  private withinRateLimit(connection: Connection): boolean {
    const now = Date.now();
    if (now - connection.windowStart >= 1000) {
      connection.windowStart = now;
      connection.windowCount = 0;
    }
    connection.windowCount += 1;
    return connection.windowCount <= COLLAB_LIMITS.maxMessagesPerSecond;
  }

  private async onDocumentUpdate(connection: Connection, payload: unknown): Promise<void> {
    const parsed = CollaborationUpdateSchema.safeParse(payload);
    if (!parsed.success) {
      this.send(connection, { type: "error", message: "Invalid collaboration update" });
      return;
    }
    const update = parsed.data;
    if (update.documentId !== connection.documentId) {
      this.send(connection, { type: "document.rejected", payload: { updateId: update.updateId, reason: "wrong_document" } });
      return;
    }

    const role = await this.authorize(connection);
    if (!role) {
      return;
    }
    if (!roleCan(role, "document.write")) {
      this.send(connection, { type: "document.rejected", payload: { updateId: update.updateId, reason: "read_only" } });
      return;
    }

    const bytes = Buffer.from(update.payload, "base64");
    try {
      Y.applyUpdate(new Y.Doc(), bytes);
    } catch {
      this.send(connection, { type: "document.rejected", payload: { updateId: update.updateId, reason: "malformed" } });
      return;
    }

    const result = await this.documents.persistUpdate({
      documentId: connection.documentId,
      actorId: connection.userId,
      clientId: connection.clientId,
      updateId: update.updateId,
      payload: bytes,
      sourceInstanceId: this.bus.instanceId
    });
    this.send(connection, { type: "document.ack", payload: { updateId: update.updateId, version: result.version, duplicate: result.duplicate } });
    if (result.duplicate) {
      return;
    }

    const outbound = {
      documentId: connection.documentId,
      updateId: update.updateId,
      version: result.version,
      payload: update.payload,
      actorId: connection.userId
    };
    this.broadcastLocal(connection.documentId, { type: "document.update", payload: outbound }, connection);
    await this.bus.publish({ type: "document.update", connectionId: connection.id, ...outbound });
    void this.documents.snapshotIfNeeded(connection.documentId).catch((error) => this.logger.warn(`snapshot failed: ${String(error)}`));
  }

  /**
   * The session and the role, both re-read from the database. An open socket is not proof of either: the event
   * that should have closed it can be late or lost. Closes the connection and returns null if one of them is gone.
   */
  private async authorize(connection: Connection): Promise<WorkspaceRole | null> {
    const [sessions, access] = await Promise.all([
      this.db
        .select({ id: sessionTable.id })
        .from(sessionTable)
        .where(and(eq(sessionTable.id, connection.sessionId), gt(sessionTable.expiresAt, new Date())))
        .limit(1),
      this.access.getDocumentAccess(connection.documentId, connection.userId)
    ]);
    if (sessions.length === 0) {
      this.revoke(connection, CLOSE_CODES.sessionRevoked, "Your session has ended");
      return null;
    }
    if (!access) {
      this.revoke(connection, CLOSE_CODES.accessRevoked, "Access to this document was removed");
      return null;
    }
    connection.role = access.role;
    return access.role;
  }

  /** A resync sends the whole document, so it needs the same checks as a write, one at a time per connection. */
  private async onSyncRequest(connection: Connection): Promise<void> {
    if (connection.resyncing) {
      return;
    }
    connection.resyncing = true;
    try {
      if (await this.authorize(connection)) {
        await this.sendState(connection);
      }
    } finally {
      connection.resyncing = false;
    }
  }

  private async onPresenceUpdate(connection: Connection, payload: unknown): Promise<void> {
    const parsed = PresenceUpdateSchema.safeParse(payload);
    if (!parsed.success || JSON.stringify(parsed.data.cursor ?? {}).length > 2000) {
      return;
    }
    // Identity always comes from the authenticated session, never from the client.
    const state = {
      connectionId: connection.id,
      userId: connection.userId,
      userName: connection.userName,
      color: connection.color,
      status: parsed.data.status,
      cursor: parsed.data.cursor,
      expiresAt: Date.now() + PRESENCE_TTL_MS
    };
    const key = this.presenceKey(connection.documentId);
    await this.bus.redis.hset(key, connection.id, JSON.stringify(state));
    await this.bus.redis.pexpire(key, PRESENCE_TTL_MS * 3);
    this.broadcastLocal(connection.documentId, { type: "presence.state", payload: state }, connection);
    await this.bus.publish({ type: "presence.state", documentId: connection.documentId, connectionId: connection.id, state });
  }

  private presenceKey(documentId: string): string {
    return `syncspace:presence:${documentId}`;
  }

  private async readPresence(documentId: string, excludeConnectionId: string): Promise<unknown[]> {
    const all = await this.bus.redis.hgetall(this.presenceKey(documentId));
    const now = Date.now();
    const live: unknown[] = [];
    const expired: string[] = [];
    for (const [connectionId, value] of Object.entries(all)) {
      try {
        const state = JSON.parse(value) as { expiresAt: number };
        if (state.expiresAt < now) {
          expired.push(connectionId);
        } else if (connectionId !== excludeConnectionId) {
          live.push(state);
        }
      } catch {
        expired.push(connectionId);
      }
    }
    if (expired.length > 0) {
      await this.bus.redis.hdel(this.presenceKey(documentId), ...expired);
    }
    return live;
  }

  /* ---------------- fan-out from other instances ---------------- */

  private onBusEvent({ instanceId, event }: BusEnvelope): void {
    const remote = instanceId !== this.bus.instanceId;
    switch (event.type) {
      case "document.update":
        if (remote || event.connectionId === SERVER_CONNECTION) {
          this.broadcastLocal(event.documentId, {
            type: "document.update",
            payload: { documentId: event.documentId, updateId: event.updateId, version: event.version, payload: event.payload, actorId: event.actorId }
          });
        }
        return;
      case "presence.state":
        if (remote) {
          this.broadcastLocal(event.documentId, { type: "presence.state", payload: event.state });
        }
        return;
      case "presence.leave":
        if (remote) {
          this.broadcastLocal(event.documentId, { type: "presence.leave", payload: { connectionId: event.connectionId } });
        }
        return;
      case "access.changed":
        for (const connection of [...this.bySocket.values()]) {
          if (connection.workspaceId !== event.workspaceId || connection.userId !== event.userId) {
            continue;
          }
          // Membership and direct shares both grant access, so ask the database what is left.
          void this.recheckAccess(connection).catch((error) => this.logger.warn(`access recheck failed: ${String(error)}`));
        }
        return;
      case "session.revoked":
        for (const connection of [...this.bySocket.values()]) {
          if (connection.sessionId === event.sessionId) {
            this.revoke(connection, CLOSE_CODES.sessionRevoked, "Your session was signed out");
          }
        }
        return;
      case "document.deleted":
        for (const connection of [...(this.byDocument.get(event.documentId) ?? [])]) {
          this.revoke(connection, CLOSE_CODES.notFound, "This document was deleted");
        }
        return;
    }
  }

  /**
   * Safety net for events that never reach the bus (an instance restart, a bulk session delete):
   * every open socket is periodically checked against the database.
   */
  async revalidate(): Promise<void> {
    const connections = [...this.bySocket.values()];
    if (connections.length === 0) {
      return;
    }
    const sessionIds = [...new Set(connections.map((connection) => connection.sessionId))];
    const live = await this.db
      .select({ id: sessionTable.id })
      .from(sessionTable)
      .where(and(inArray(sessionTable.id, sessionIds), gt(sessionTable.expiresAt, new Date())));
    const liveIds = new Set(live.map((row) => row.id));
    const roleCache = new Map<string, WorkspaceRole | null>();
    for (const connection of connections) {
      if (!liveIds.has(connection.sessionId)) {
        this.revoke(connection, CLOSE_CODES.sessionRevoked, "Your session has ended");
        continue;
      }
      await this.recheckAccess(connection, roleCache);
    }
  }

  private async recheckAccess(connection: Connection, cache?: Map<string, WorkspaceRole | null>): Promise<void> {
    const key = `${connection.documentId}:${connection.userId}`;
    let role = cache?.get(key);
    if (role === undefined) {
      role = (await this.access.getDocumentAccess(connection.documentId, connection.userId))?.role ?? null;
      cache?.set(key, role);
    }
    if (!this.bySocket.has(connection.socket)) {
      return;
    }
    if (!role) {
      this.revoke(connection, CLOSE_CODES.accessRevoked, "Access to this document was removed");
    } else if (role !== connection.role) {
      connection.role = role;
      this.send(connection, { type: "access.updated", payload: { role } });
    }
  }

  /* ---------------- helpers ---------------- */

  private revoke(connection: Connection, code: number, reason: string): void {
    this.send(connection, { type: "access.revoked", payload: { code, reason } });
    connection.socket.close(code, reason);
    this.drop(connection.socket);
  }

  private send(connection: Connection, message: unknown): void {
    if (connection.socket.readyState === WebSocket.OPEN) {
      connection.socket.send(JSON.stringify(message));
    }
  }

  private broadcastLocal(documentId: string, message: unknown, exclude?: Connection): void {
    const set = this.byDocument.get(documentId);
    if (!set) {
      return;
    }
    const serialized = JSON.stringify(message);
    for (const connection of set) {
      if (connection !== exclude && connection.socket.readyState === WebSocket.OPEN) {
        connection.socket.send(serialized);
      }
    }
  }
}
