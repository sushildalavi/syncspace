/**
 * Repeatable load test for the collaboration path.
 *
 * It signs up a real user through the API, creates a workspace and documents, opens many authenticated
 * WebSocket clients spread across one or more API instances, and has writers apply Yjs edits.
 * It reports: connect time, ack latency (client -> persisted -> ack), propagation latency (writer's
 * edit -> visible in a reader, split by whether the reader is on the writer's instance), throughput, and
 * the time to reconnect. Afterwards it reads each document back from the server and checks that every
 * acknowledged edit is in it and that every client holds exactly that text.
 *
 *   tsx src/main.ts --apis http://localhost:3201,http://localhost:3202 --origin http://localhost:3200 \
 *     --docs 2 --writers 5 --readers 20 --updates 100 --interval 50 [--seed 1] [--out result.json]
 *
 * --out also writes every latency sample, so percentiles can be recomputed from the raw data.
 */
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import WebSocket from "ws";
import * as Y from "yjs";
import { seededRandom } from "./random.js";
import { summarize } from "./stats.js";

const { values } = parseArgs({
  options: {
    apis: { type: "string", default: "http://localhost:3201" },
    origin: { type: "string", default: "http://localhost:3200" },
    docs: { type: "string", default: "2" },
    writers: { type: "string", default: "3" },
    readers: { type: "string", default: "10" },
    updates: { type: "string", default: "50" },
    interval: { type: "string", default: "40" },
    seed: { type: "string", default: "1" },
    reconnect: { type: "string", default: "20" },
    out: { type: "string" },
    json: { type: "boolean", default: false }
  }
});
const apis = values.apis!.split(",");
const origin = values.origin!;
const docCount = Number(values.docs);
const writersPerDoc = Number(values.writers);
const readersPerDoc = Number(values.readers);
const updatesPerWriter = Number(values.updates);
const interval = Number(values.interval);
const perDoc = writersPerDoc + readersPerDoc;
const seed = Number(values.seed);
const reconnectCount = Number(values.reconnect);
const random = seededRandom(seed);
const MARKER = /\[w\d+:\d+\]/g;

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const fromB64 = (value: string) => new Uint8Array(Buffer.from(value, "base64"));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let ipCounter = 1;
const headersFor = (extra: Record<string, string> = {}) => ({
  "content-type": "application/json",
  origin,
  "x-forwarded-for": `10.9.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`,
  ...extra
});

async function call(api: string, path: string, init: { method?: string; body?: unknown; cookie?: string } = {}) {
  const response = await fetch(`${api}${path}`, {
    method: init.method ?? "GET",
    headers: headersFor(init.cookie ? { cookie: init.cookie } : {}),
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) })
  });
  const data = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) throw new Error(`${init.method ?? "GET"} ${path} -> ${response.status} ${JSON.stringify(data)}`);
  return { data, response };
}

async function newSession(api: string, label: string): Promise<string> {
  const email = `${label}-${randomUUID().slice(0, 8)}@load.test`;
  const body = { email, password: "load-test-password-1", name: label };
  await call(api, "/api/auth/sign-up/email", { method: "POST", body });
  const { response } = await call(api, "/api/auth/sign-in/email", { method: "POST", body: { email, password: body.password } });
  return response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

type Client = {
  ws: WebSocket;
  doc: Y.Doc;
  api: string;
  role: "writer" | "reader";
  documentId: string;
  pendingAcks: Map<string, { sentAt: number; marker: string }>;
  seen: Set<string>;
};

const ackLatencies: number[] = [];
const sameInstanceLatencies: number[] = [];
const crossInstanceLatencies: number[] = [];
const connectTimes: number[] = [];
const ackedMarkers = new Set<string>();
let sent = 0;
let acked = 0;
let rejected = 0;
const sentAt = new Map<string, { at: number; api: string }>();

async function connect(api: string, cookie: string, documentId: string, role: Client["role"], timings = connectTimes): Promise<Client> {
  const started = performance.now();
  const client: Client = { ws: null as never, doc: new Y.Doc(), api, role, documentId, pendingAcks: new Map(), seen: new Set() };
  // Look only at newly inserted text. Scanning the whole document on every update would load the generator itself.
  client.doc.getText("body").observe((event) => {
    const now = performance.now();
    for (const part of event.changes.delta) {
      if (typeof part.insert !== "string") continue;
      for (const marker of part.insert.match(MARKER) ?? []) {
        if (client.seen.has(marker)) continue;
        client.seen.add(marker);
        const origin = sentAt.get(marker);
        if (origin && role === "reader") (origin.api === api ? sameInstanceLatencies : crossInstanceLatencies).push(now - origin.at);
      }
    }
  });
  const ws = new WebSocket(`${api.replace("http", "ws")}/collaboration?documentId=${documentId}&clientId=${randomUUID()}`, { headers: { cookie, origin } });
  client.ws = ws;
  await new Promise<void>((resolve, reject) => {
    ws.on("message", (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type === "document.snapshot") {
        Y.applyUpdate(client.doc, fromB64(message.payload.snapshot), "remote");
        timings.push(performance.now() - started);
        resolve();
      } else if (message.type === "document.ack") {
        const pending = client.pendingAcks.get(message.payload.updateId);
        if (pending) {
          ackLatencies.push(performance.now() - pending.sentAt);
          ackedMarkers.add(pending.marker);
          client.pendingAcks.delete(message.payload.updateId);
          acked += 1;
        }
      } else if (message.type === "document.rejected") {
        rejected += 1;
      } else if (message.type === "document.update") {
        Y.applyUpdate(client.doc, fromB64(message.payload.payload), "remote");
      }
    });
    ws.once("error", reject);
    ws.once("close", (code) => reject(new Error(`socket closed during connect (${code})`)));
  });
  return client;
}

async function main() {
  const wallStart = performance.now();
  console.error(`Setting up ${docCount} document(s) across ${apis.length} API instance(s)…`);
  const cookie = await newSession(apis[0]!, "owner");
  const { data: workspace } = await call(apis[0]!, "/workspaces", { method: "POST", cookie, body: { name: "Load test" } });
  const workspaceId = (workspace as { id: string }).id;

  const docIds: string[] = [];
  for (let d = 0; d < docCount; d += 1) {
    const { data } = await call(apis[0]!, `/workspaces/${workspaceId}/documents`, { method: "POST", cookie, body: { title: `Load ${d}` } });
    docIds.push((data as { id: string }).id);
  }

  // One session opens every socket. Authorization is still checked per connection, and the cookie is valid on
  // every instance because sessions live in PostgreSQL.
  const allClients: Client[] = [];
  for (const documentId of docIds) {
    allClients.push(
      ...(await Promise.all(Array.from({ length: perDoc }, (_, index) => connect(apis[index % apis.length]!, cookie, documentId, index < writersPerDoc ? "writer" : "reader"))))
    );
  }
  const writers = allClients.filter((c) => c.role === "writer");
  console.error(`Connected ${allClients.length} clients. ${writers.length} writers x ${updatesPerWriter} updates…`);

  // Drawn up front, so the schedule depends on the seed and not on the order in which writers wake.
  const pauses = writers.map(() => Array.from({ length: updatesPerWriter }, () => interval * (0.5 + random())));
  const writeStart = performance.now();
  await Promise.all(
    writers.map(async (client, writerIndex) => {
      const text = client.doc.getText("body");
      for (let n = 0; n < updatesPerWriter; n += 1) {
        const marker = `[w${writerIndex}:${n}]`;
        let update: Uint8Array = new Uint8Array();
        const capture = (u: Uint8Array, origin: unknown) => {
          if (origin !== "remote") update = u;
        };
        client.doc.on("update", capture);
        sentAt.set(marker, { at: performance.now(), api: client.api });
        text.insert(text.length, marker);
        client.doc.off("update", capture);
        const updateId = randomUUID();
        client.pendingAcks.set(updateId, { sentAt: performance.now(), marker });
        client.ws.send(JSON.stringify({ type: "document.update", payload: { documentId: client.documentId, updateId, payload: b64(update) } }));
        sent += 1;
        await sleep(pauses[writerIndex]![n]!);
      }
    })
  );
  const writeMs = performance.now() - writeStart;

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && acked + rejected < sent) await sleep(100);
  await sleep(1500);

  // The server's persisted state, read through a new connection, is the reference for every other check.
  let diverged = 0;
  const persisted = new Set<string>();
  for (let d = 0; d < docIds.length; d += 1) {
    const fresh = await connect(apis[d % apis.length]!, cookie, docIds[d]!, "writer", []);
    const reference = fresh.doc.getText("body").toString();
    for (const marker of reference.match(MARKER) ?? []) persisted.add(marker);
    const group = allClients.slice(d * perDoc, (d + 1) * perDoc);
    diverged += group.filter((client) => client.doc.getText("body").toString() !== reference).length;
    fresh.ws.close();
  }
  const missingAcknowledged = [...ackedMarkers].filter((marker) => !persisted.has(marker)).length;

  const reconnectTimes: number[] = [];
  const chosen = [...allClients].map((client) => ({ client, order: random() })).sort((a, b) => a.order - b.order).slice(0, Math.min(reconnectCount, allClients.length));
  for (const { client } of chosen) {
    client.ws.close();
    // As a "writer", so that the edits already in the snapshot are not counted as propagation samples.
    const again = await connect(client.api, cookie, client.documentId, "writer", reconnectTimes);
    again.ws.close();
  }

  const propagation = [...sameInstanceLatencies, ...crossInstanceLatencies];
  const result = {
    config: { apis: apis.length, documents: docCount, writersPerDoc, readersPerDoc, updatesPerWriter, intervalMs: interval, clients: allClients.length, seed },
    connectMs: summarize(connectTimes),
    ackMs: summarize(ackLatencies),
    propagationMs: summarize(propagation),
    sameInstancePropagationMs: summarize(sameInstanceLatencies),
    crossInstancePropagationMs: summarize(crossInstanceLatencies),
    reconnectMs: summarize(reconnectTimes),
    throughput: { updatesSent: sent, updatesAcked: acked, rejected, updatesPerSecond: Number((acked / (writeMs / 1000)).toFixed(1)), writeSeconds: Number((writeMs / 1000).toFixed(1)) },
    convergence: { divergedClients: diverged, markersExpected: writers.length * updatesPerWriter, markersPersisted: persisted.size, missingAcknowledged },
    totalSeconds: Number(((performance.now() - wallStart) / 1000).toFixed(1))
  };
  allClients.forEach((client) => client.ws.close());
  if (values.out) {
    const round = (samples: number[]) => samples.map((value) => Number(value.toFixed(2)));
    writeFileSync(values.out, JSON.stringify({ ...result, samples: { connectMs: round(connectTimes), ackMs: round(ackLatencies), sameInstancePropagationMs: round(sameInstanceLatencies), crossInstancePropagationMs: round(crossInstanceLatencies), reconnectMs: round(reconnectTimes) } }));
  }
  console.log(values.json ? JSON.stringify(result) : JSON.stringify(result, null, 2));
  if (diverged > 0 || missingAcknowledged > 0 || acked < sent || rejected > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
