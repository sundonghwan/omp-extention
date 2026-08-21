import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";

const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;

export type ProtectedFailure = {
  readonly ok: false;
  readonly reason: string;
};

export type ProtectedReadResult<T> =
  | { readonly ok: true; readonly value: T | null }
  | ProtectedFailure;

export type ProtectedWriteResult = { readonly ok: true } | ProtectedFailure;

export interface ProtectedJsonOptions<T> {
  readonly schemaVersion: number;
  readonly validate: (value: unknown) => value is T;
}

export interface ProtectedFileDependencies {
  readonly getUid?: () => number;
  readonly randomUUID?: () => string;
}

function errno(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as NodeJS.ErrnoException).code)
    : undefined;
}

function currentUid(dependencies: ProtectedFileDependencies): number | undefined {
  if (dependencies.getUid) return dependencies.getUid();
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

function failure(reason: string): ProtectedFailure {
  return { ok: false, reason };
}

function modeOf(mode: number): number {
  return mode & 0o777;
}

export async function validateProtectedDirectory(
  directory: string,
  dependencies: ProtectedFileDependencies = {},
): Promise<ProtectedWriteResult> {
  const uid = currentUid(dependencies);
  if (uid === undefined) return failure("current owner cannot be determined");

  try {
    const metadata = await lstat(directory);
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
      return failure("protected directory is not a regular directory");
    }
    if (metadata.uid !== uid) return failure("protected directory owner mismatch");
    if (modeOf(metadata.mode) !== DIRECTORY_MODE) {
      return failure("protected directory permissions must be 0700");
    }
    return { ok: true };
  } catch {
    return failure("protected directory cannot be inspected");
  }
}

export async function ensureProtectedDirectory(
  directory: string,
  dependencies: ProtectedFileDependencies = {},
): Promise<ProtectedWriteResult> {
  try {
    await mkdir(directory, { recursive: true, mode: DIRECTORY_MODE });
  } catch {
    return failure("protected directory cannot be created");
  }
  return validateProtectedDirectory(directory, dependencies);
}

async function openProtectedFile(
  path: string,
  dependencies: ProtectedFileDependencies,
): Promise<FileHandle | ProtectedFailure | null> {
  const directory = dirname(path);
  let directoryMetadata;
  try {
    directoryMetadata = await lstat(directory);
  } catch (error) {
    if (errno(error) === "ENOENT") return null;
    return failure("protected directory cannot be inspected");
  }
  if (!directoryMetadata.isDirectory()) {
    return failure("protected directory is not a regular directory");
  }

  const directoryResult = await validateProtectedDirectory(directory, dependencies);
  if (!directoryResult.ok) return directoryResult;

  let pathMetadata;
  try {
    pathMetadata = await lstat(path);
  } catch (error) {
    if (errno(error) === "ENOENT") return null;
    return failure("protected file cannot be inspected");
  }

  const uid = currentUid(dependencies);
  if (uid === undefined) return failure("current owner cannot be determined");
  if (pathMetadata.isSymbolicLink() || !pathMetadata.isFile()) {
    return failure("protected file must be a regular file, not a symlink");
  }
  if (pathMetadata.uid !== uid) return failure("protected file owner mismatch");
  if (modeOf(pathMetadata.mode) !== FILE_MODE) {
    return failure("protected file permissions must be 0600");
  }

  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return failure("protected file cannot be opened without following symlinks");
  }

  try {
    const openedMetadata = await handle.stat();
    if (!openedMetadata.isFile()) {
      await handle.close();
      return failure("protected file must be a regular file");
    }
    if (openedMetadata.uid !== uid) {
      await handle.close();
      return failure("protected file owner mismatch");
    }
    if (modeOf(openedMetadata.mode) !== FILE_MODE) {
      await handle.close();
      return failure("protected file permissions must be 0600");
    }
    if (openedMetadata.dev !== pathMetadata.dev || openedMetadata.ino !== pathMetadata.ino) {
      await handle.close();
      return failure("protected file changed while it was opened");
    }
    return handle;
  } catch {
    try {
      await handle.close();
    } catch {
      // The verification failure remains the actionable error.
    }
    return failure("protected file metadata cannot be verified");
  }
}

export class ProtectedJsonStore<T> {
  readonly #path: string;
  readonly #options: ProtectedJsonOptions<T>;
  readonly #dependencies: ProtectedFileDependencies;

  constructor(
    path: string,
    options: ProtectedJsonOptions<T>,
    dependencies: ProtectedFileDependencies = {},
  ) {
    this.#path = resolve(path);
    this.#options = options;
    this.#dependencies = dependencies;
  }

  get path(): string {
    return this.#path;
  }

  async read(): Promise<ProtectedReadResult<T>> {
    const opened = await openProtectedFile(this.#path, this.#dependencies);
    if (opened === null) return { ok: true, value: null };
    if ("ok" in opened) return opened;

    let contents: string;
    try {
      contents = await opened.readFile("utf8");
    } catch {
      return failure("protected JSON cannot be read");
    } finally {
      try {
        await opened.close();
      } catch {
        // A read result must not hide the earlier I/O outcome.
      }
    }

    let value: unknown;
    try {
      value = JSON.parse(contents);
    } catch {
      return failure("protected file contains malformed JSON");
    }

    if (
      typeof value !== "object" ||
      value === null ||
      !("schemaVersion" in value) ||
      value.schemaVersion !== this.#options.schemaVersion
    ) {
      return failure("protected file has an unknown schema version");
    }
    if (!this.#options.validate(value)) {
      return failure("protected file does not match its schema");
    }
    return { ok: true, value };
  }

  async write(value: T): Promise<ProtectedWriteResult> {
    if (
      typeof value !== "object" ||
      value === null ||
      !("schemaVersion" in value) ||
      value.schemaVersion !== this.#options.schemaVersion ||
      !this.#options.validate(value)
    ) {
      return failure("refusing to write JSON that does not match its schema");
    }

    const directory = dirname(this.#path);
    const directoryResult = await ensureProtectedDirectory(directory, this.#dependencies);
    if (!directoryResult.ok) return directoryResult;

    const existing = await this.read();
    if (!existing.ok) return existing;

    let contents: string;
    try {
      contents = `${JSON.stringify(value)}\n`;
    } catch {
      return failure("protected JSON cannot be serialized");
    }

    const makeUuid = this.#dependencies.randomUUID ?? randomUUID;
    const temporaryPath = join(directory, `.${basename(this.#path)}.${makeUuid()}.tmp`);
    let handle: FileHandle | undefined;
    try {
      handle = await open(
        temporaryPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        FILE_MODE,
      );
      await handle.chmod(FILE_MODE);
      await handle.writeFile(contents, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temporaryPath, this.#path);
      return { ok: true };
    } catch {
      return failure("protected JSON cannot be written atomically");
    } finally {
      if (handle) {
        try {
          await handle.close();
        } catch {
          // Cleanup is best effort after the write has already failed.
        }
      }
      try {
        await unlink(temporaryPath);
      } catch {
        // A successful rename removes the temporary name; failed writes retain their failure.
      }
    }
  }
}
