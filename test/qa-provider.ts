// Offline control-plane simulator; never invokes a command, connects to Vercel or evaluates files.
import { Readable } from "node:stream";
import { crc32, deflateSync } from "node:zlib";
import type { NetworkPolicy, Sandbox } from "@vercel/sandbox";

function chunk(tag: string, data: Buffer) {
  const b = Buffer.alloc(data.length + 12);
  b.writeUInt32BE(data.length);
  b.write(tag, 4);
  data.copy(b, 8);
  b.writeUInt32BE(crc32(b.subarray(4, -4)), data.length + 8);
  return b;
}

export function png(width: number, height: number) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("tEXt", Buffer.from("comment\0private")),
    chunk("IDAT", deflateSync(Buffer.alloc((1 + width * 3) * height))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
export const success = {
  status: "pass",
  steps: ["home", "pricing", "undecided", "refused", "accepted", "collector-failure", "revoked"],
  stoppedAt: null,
  invariant: null,
  captures: ["home", "price"],
  original: { target: "academy-checkout", fixtureOffer: true },
  activations: [
    { step: "undecided", input: "pointer", destinationMatched: true, attribution: "absent" },
    { step: "refused", input: "pointer", destinationMatched: true, attribution: "absent" },
    { step: "accepted", input: "pointer", destinationMatched: true, attribution: "valid" },
    { step: "accepted", input: "keyboard", destinationMatched: true, attribution: "valid" },
    { step: "collector-failure", input: "pointer", destinationMatched: true, attribution: "valid" },
    { step: "revoked", input: "pointer", destinationMatched: true, attribution: "absent" },
  ],
  network: { blocked: 0, collector: 4, failedCollector: 1, checkout: 6 },
  consoleErrors: 1,
};

export function provider(mode = "pass", goal?: (side: string, device: string) => unknown) {
  const events: string[] = [];
  const directories: { command: string; cwd?: string | undefined }[] = [];
  let count = 0;
  const create = async (options: NonNullable<Parameters<typeof Sandbox.create>[0]>) => {
    const side = ["snapshot", "head", "base"][count++];
    const source = options.source;
    const id = source?.type === "snapshot" ? source.snapshotId : undefined;
    const emit = (value: string) => events.push(`${side}:${value}`);
    emit(`create:${JSON.stringify(options.networkPolicy)}:${options.ports?.length}`);
    if (mode === "access") throw Error("secret-marker");
    const vm = {
      cwd: mode === "fail" ? "/vercel/sandbox" : "/",
      routes: [],
      sourceSnapshotId: id,
      networkPolicy: mode === "unsafe" && id ? "allow-all" : options.networkPolicy,
      memory: 8192,
      duration: 200,
      activeCpuUsageMs: 100,
      networkTransfer: { ingress: 10, egress: 5 },
      async update({ networkPolicy }: { networkPolicy: NetworkPolicy }) {
        emit(`update:${JSON.stringify(networkPolicy)}`);
        this.networkPolicy = networkPolicy;
      },
      async snapshot({ expiration }: { expiration: number }) {
        if (expiration !== 86_400_000) throw Error("Expected minimum snapshot expiration");
        emit("snapshot");
        if (mode === "orphan") throw Error("lost snapshot response");
        return { status: "created", snapshotId: "trusted", delete: async () => emit("expire") };
      },
      async stop() {
        emit("stop");
        if (mode === "cleanup") throw Error("secret-marker");
      },
      async readFile({ path }: { path: string }) {
        if (goal && path.endsWith("goal.webm")) {
          const header = Buffer.from("1a45dfa37765626d1f43b675", "hex");
          return Readable.from([header, Buffer.alloc(256)]);
        }
        return Readable.from([path.startsWith("tools/mobile/") ? png(390, 844) : png(1440, 900)]);
      },
      async writeFiles(files: { path: string }[]) {
        emit(`upload:${files.map((f) => f.path).join(",")}`);
      },
      async runCommand({
        cmd,
        args,
        env,
        cwd,
      }: {
        cwd?: string;
        cmd: string;
        args: string[];
        env?: Record<string, string>;
      }) {
        const command = [cmd, ...args].join(" ");
        directories.push({ command, cwd });
        emit(command);
        if (env) emit(JSON.stringify(env));
        const failedInstall =
          (mode === "install" && command.startsWith("npm install --prefix ")) ||
          (mode === "collision" && command === "mkdir landing");
        const broken = side === "head" && mode === "fail";
        const body =
          args[0] === "-v"
            ? "v26.8.1"
            : args[0] === "qa-goal.mjs" && goal
              ? JSON.stringify(goal(side ?? "", args[1] ?? ""))
              : args[0] === "qa-driver.mjs"
                ? JSON.stringify(
                    broken
                      ? {
                          ...success,
                          status: "fail",
                          steps: [],
                          stoppedAt: "home",
                          invariant: "tracking-without-consent",
                          captures: ["home"],
                          activations: [],
                          network: { blocked: 1, collector: 0, failedCollector: 0, checkout: 0 },
                        }
                      : success,
                  )
                : JSON.stringify({
                    success: true,
                    data: {
                      result: "HeadlessChrome/159.0.0.0",
                      cdpUrl:
                        "ws://127.0.0.1:12345/devtools/browser/00000000-0000-0000-0000-000000000000",
                    },
                  });
        return {
          wait: async () => ({
            exitCode: failedInstall || (mode === "build" && command === "npm run build") ? 1 : 0,
            async *logs() {
              yield { stream: "stdout", data: failedInstall ? "secret-marker" : body };
            },
          }),
        };
      },
    };
    return {
      persistent: options.persistent,
      currentSession: () => vm,
      delete: async ({ deleteOrphanSnapshots }: { deleteOrphanSnapshots: boolean }) => {
        if (deleteOrphanSnapshots) emit("purge");
        emit("delete");
      },
    };
  };
  return { create, events, directories };
}
