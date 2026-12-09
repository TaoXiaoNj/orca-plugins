// The plugin worker runs on Node but Orca's default typings stop at the host API. These are the
// few Node globals and modules the worker uses, declared just enough for editor type-checking.
declare const process: { env: Record<string, string | undefined> }

declare class Buffer extends Uint8Array {
  static allocUnsafe(size: number): Buffer
  static from(value: Uint8Array): Buffer
  static from(value: string, encoding?: string): Buffer
  static concat(list: readonly Uint8Array[]): Buffer
  lastIndexOf(value: number): number
  toString(encoding?: string): string
  subarray(start?: number, end?: number): Buffer
}

declare module 'node:fs' {
  export interface Dirent {
    name: string
    isDirectory(): boolean
    isFile(): boolean
  }
  export interface Stats {
    size: number
    mtimeMs: number
  }
  export function statSync(path: string): Stats
  export function openSync(path: string, flags: string): number
  export function closeSync(fd: number): void
  export function readSync(
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null
  ): number
  export function readdirSync(path: string): string[]
  export function readdirSync(
    path: string,
    options: { withFileTypes: true }
  ): Dirent[]
  export function readFileSync(path: string): Buffer
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function writeFileSync(path: string, data: string): void
  export function appendFileSync(path: string, data: string): void
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void
  export function mkdtempSync(prefix: string): string
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void
}

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}

declare module 'node:path' {
  export function join(...parts: string[]): string
  export function basename(path: string, suffix?: string): string
}

declare module 'node:zlib' {
  export function gunzipSync(data: Uint8Array): Buffer
  export function gzipSync(data: Uint8Array): Buffer
}

declare module 'node:child_process' {
  export function execFileSync(
    file: string,
    args: readonly string[],
    options?: { encoding?: 'utf8'; timeout?: number }
  ): string
}

declare module 'node:sqlite' {
  export class DatabaseSync {
    constructor(path: string, options?: { readOnly?: boolean })
    exec(sql: string): void
    prepare(sql: string): { all(): Record<string, unknown>[] }
    close(): void
  }
}
