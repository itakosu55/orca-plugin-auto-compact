declare namespace NodeJS {
  interface ErrnoException extends Error {
    errno?: number;
    code?: string;
    path?: string;
    syscall?: string;
  }
  type ProcessEnv = Record<string, string | undefined>;
  interface Timeout {
    unref(): this;
    ref(): this;
  }
}

declare interface Buffer extends Uint8Array {
  toString(encoding?: string): string;
  indexOf(value: number, byteOffset?: number): number;
  subarray(start?: number, end?: number): Buffer;
}

declare const Buffer: {
  from(value: string, encoding?: string): Buffer;
  concat(list: readonly Uint8Array[]): Buffer;
  byteLength(string: string, encoding?: string): number;
};

declare const process: {
  readonly pid: number;
  readonly platform: string;
  readonly execPath: string;
  readonly argv: string[];
  readonly env: NodeJS.ProcessEnv;
  cwd(): string;
  exit(code?: number): never;
  kill(pid: number, signal?: string | number): true;
};

declare module "node:fs" {
  export interface Stats {
    mode: number;
    mtimeMs: number;
    isFile(): boolean;
    isDirectory(): boolean;
    isSocket(): boolean;
  }
  export const constants: {
    O_CREAT: number;
    O_EXCL: number;
    O_WRONLY: number;
    X_OK: number;
  };
  export function existsSync(path: string): boolean;
  export function statSync(path: string): Stats;
  export function lstatSync(path: string): Stats;
  export function mkdirSync(path: string, options?: { recursive?: boolean; mode?: number }): string | undefined;
  export function readFileSync(path: string, encoding: "utf8"): string;
  export function writeFileSync(
    path: string,
    data: string,
    options?: { encoding?: string; mode?: number } | "utf8"
  ): void;
  export function appendFileSync(
    path: string,
    data: string,
    options?: { encoding?: string; mode?: number }
  ): void;
  export function openSync(path: string, flags: number, mode?: number): number;
  export function writeSync(fd: number, data: string): number;
  export function closeSync(fd: number): void;
  export function chmodSync(path: string, mode: number): void;
  export function linkSync(existingPath: string, newPath: string): void;
  export function renameSync(oldPath: string, newPath: string): void;
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  export function mkdtempSync(prefix: string): string;
  export function accessSync(path: string, mode?: number): void;
  export function realpathSync(path: string): string;
  export interface ReadStream {
    once(event: "error", listener: (err: Error) => void): this;
    removeListener(event: "error", listener: (err: Error) => void): this;
    destroy(): void;
  }
  export function createReadStream(path: string, options?: { encoding?: string }): ReadStream;
}

declare module "node:os" {
  export function homedir(): string;
  export function tmpdir(): string;
}

declare module "node:path" {
  export const sep: string;
  export const delimiter: string;
  export function join(...paths: string[]): string;
  export function resolve(...paths: string[]): string;
  export function isAbsolute(p: string): boolean;
  export function dirname(p: string): string;
  export function basename(p: string): string;
}

declare module "node:url" {
  export function fileURLToPath(url: string | URL): string;
}

declare module "node:crypto" {
  export function randomUUID(): string;
}

declare module "node:readline" {
  export interface Interface extends AsyncIterable<string> {
    once(event: "error", listener: (err: Error) => void): this;
    removeListener(event: "error", listener: (err: Error) => void): this;
    close(): void;
  }
  export function createInterface(options: { input: unknown; crlfDelay?: number }): Interface;
}

declare module "node:net" {
  export class Socket {
    readonly destroyed: boolean;
    write(data: string | Uint8Array): boolean;
    end(data?: string): this;
    destroy(): this;
    on(event: "data", listener: (chunk: Buffer) => void): this;
    on(event: "end" | "close" | "error", listener: () => void): this;
    once(event: "connect" | "close" | "error", listener: () => void): this;
  }
  export class Server {
    listen(path: string, listeningListener?: () => void): this;
    close(cb?: () => void): this;
    once(event: "listening", listener: () => void): this;
    once(event: "error", listener: (err: Error) => void): this;
    removeListener(event: "listening" | "error", listener: (...args: never[]) => void): this;
  }
  export function createServer(connectionListener?: (socket: Socket) => void): Server;
  export function createConnection(options: { path: string }): Socket;
}

declare module "node:child_process" {
  export interface ExecFileOptions {
    timeout?: number;
    maxBuffer?: number;
    env?: NodeJS.ProcessEnv;
  }
  export interface ChildProcess {
    readonly stdin: { end(data?: string): void } | null;
  }
  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ): ChildProcess;
}

declare module "node:util" {
  export function promisify<T1, T2, T3, R>(
    fn: (arg1: T1, arg2: T2, arg3: T3, cb: (err: Error | null, ...res: R[]) => void) => unknown
  ): (arg1: T1, arg2: T2, arg3: T3) => Promise<{ stdout: string; stderr: string }>;
}
