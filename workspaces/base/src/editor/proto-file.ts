import fs from 'node:fs';

/** A field of a message of a `.proto`. */
export interface ProtoFileField {
  /** Its name in the `.proto`: `order_id`. */
  readonly name: string;
  /** Its name in protobuf-es and in a DTO: `orderId`. */
  readonly local: string;
  readonly number: number;
  readonly label: 'single' | 'optional' | 'repeated' | 'map';
  /** Its type as written (of the value, for a map): `int64`, `Line`, `google.protobuf.Timestamp`. */
  readonly type: string;
  /** The `oneof` it belongs to. */
  readonly oneof?: string;
}

/** A message of a `.proto`, by its full name below the package (`Order`, `Order.Line`). */
export interface ProtoFileMessage {
  readonly name: string;
  readonly fields: readonly ProtoFileField[];
}

/** A method of a service of a `.proto`. */
export interface ProtoFileMethod {
  readonly name: string;
  /** The type names as written: `GetOrderRequest`, `google.protobuf.Empty`. */
  readonly input: string;
  readonly output: string;
  readonly isClientStream: boolean;
  readonly isServerStream: boolean;
}

/** What the editor reads of a `.proto`: its package, its messages, enums and services. */
export interface ProtoFile {
  readonly package: string;
  /** The messages by their full name below the package. */
  readonly messages: ReadonlyMap<string, ProtoFileMessage>;
  /** The enums by their full name below the package. */
  readonly enums: ReadonlySet<string>;
  readonly services: ReadonlyMap<string, readonly ProtoFileMethod[]>;
}

/** A file read, with the time it was changed. */
interface ReadFile {
  readonly mtimeMs: number;
  readonly proto: ProtoFile | undefined;
}

/** The tokens of a `.proto`: names (with dots), numbers, strings and single signs. */
const TOKEN =
  /\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z_.][\w.]*|-?\d[\w.]*|[^\s])/g;

/**
 * Reads `.proto` files for the editor: a parser of the parts a contract is compared with
 * (package, messages with their fields, nested messages and `oneof`s, enums, services and their
 * methods); options, reserved ranges and extensions are skipped. Read through node fs and kept until
 * the file changes, so a keystroke costs a `stat`.
 * @see Protocol Buffers (proto3)
 */
export interface ProtoFiles {
  /** The file at `file`; `undefined` when it does not exist. */
  read(file: string): ProtoFile | undefined;
  /** The file of a `.proto` text. */
  parse(text: string): ProtoFile;
  /**
   * The message a type name of a field or method stands for, as protoc resolves it: from the
   * scope of `scope` (a message's full name) outwards, then the package, then as written.
   */
  messageOf(proto: ProtoFile, type: string, scope?: string): ProtoFileMessage | undefined;
  /** Whether a type name stands for an enum of the file. */
  isEnum(proto: ProtoFile, type: string, scope?: string): boolean;
}

class ProtoFilesImpl implements ProtoFiles {
  private readonly _files = new Map<string, ReadFile>();

  read(file: string): ProtoFile | undefined {
    let mtimeMs: number;
    try {
      mtimeMs = fs.statSync(file).mtimeMs;
    } catch {
      return undefined;
    }
    const known = this._files.get(file);
    if (known?.mtimeMs === mtimeMs) {
      return known.proto;
    }
    let proto: ProtoFile | undefined;
    try {
      proto = this.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      proto = undefined;
    }
    this._files.set(file, { mtimeMs, proto });
    return proto;
  }

  parse(text: string): ProtoFile {
    const tokens = [...text.matchAll(TOKEN)].flatMap((m) => (m[1] === undefined ? [] : [m[1]]));
    const state = {
      at: 0,
      package: '',
      messages: new Map<string, ProtoFileMessage>(),
      enums: new Set<string>(),
      services: new Map<string, ProtoFileMethod[]>(),
    };
    const peek = (): string | undefined => tokens[state.at];
    const next = (): string => tokens[state.at++] ?? '';
    /** Skips a statement up to its `;`, or a block with its braces. */
    const skip = (): void => {
      let depth = 0;
      while (state.at < tokens.length) {
        const t = next();
        if (t === '{') {
          depth++;
        } else if (t === '}') {
          depth--;
          if (depth <= 0) {
            return;
          }
        } else if (t === ';' && depth === 0) {
          return;
        }
      }
    };
    const enumOf = (scope: string): void => {
      state.enums.add(scope === '' ? next() : `${scope}.${next()}`);
      next();
      let depth = 1;
      while (state.at < tokens.length && depth > 0) {
        const t = next();
        depth += t === '{' ? 1 : t === '}' ? -1 : 0;
      }
    };
    const fieldOf = (fields: ProtoFileField[], first: string, oneof: string | undefined): void => {
      let label: ProtoFileField['label'] = 'single';
      let type = first;
      if (first === 'repeated' || first === 'optional' || first === 'required') {
        label = first === 'repeated' ? 'repeated' : first === 'optional' ? 'optional' : 'single';
        type = next();
      } else if (first === 'map') {
        next(); // <
        next(); // key type
        next(); // ,
        type = next();
        next(); // >
        label = 'map';
      }
      const name = next();
      next(); // =
      const number = Number(next());
      skip();
      fields.push({
        name,
        local: name.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase()),
        number,
        label,
        type: type.replace(/^\./, ''),
        ...(oneof === undefined ? {} : { oneof }),
      });
    };
    const messageOf = (scope: string): void => {
      const name = scope === '' ? next() : `${scope}.${next()}`;
      next(); // {
      const fields: ProtoFileField[] = [];
      state.messages.set(name, { name, fields });
      while (state.at < tokens.length && peek() !== '}') {
        const t = next();
        if (t === 'message') {
          messageOf(name);
        } else if (t === 'enum') {
          enumOf(name);
        } else if (t === 'oneof') {
          const oneof = next();
          next(); // {
          while (state.at < tokens.length && peek() !== '}') {
            const inner = next();
            if (inner === 'option') {
              skip();
            } else {
              fieldOf(fields, inner, oneof);
            }
          }
          next(); // }
        } else if (['option', 'reserved', 'extensions', 'extend', ';'].includes(t)) {
          if (t !== ';') {
            skip();
          }
        } else {
          fieldOf(fields, t, undefined);
        }
      }
      next(); // }
    };
    const typeOf = (): { readonly type: string; readonly isStream: boolean } => {
      next(); // (
      let type = next();
      const isStream = type === 'stream';
      if (isStream) {
        type = next();
      }
      next(); // )
      return { type: type.replace(/^\./, ''), isStream };
    };
    const serviceOf = (): void => {
      const name = next();
      next(); // {
      const methods: ProtoFileMethod[] = [];
      state.services.set(name, methods);
      while (state.at < tokens.length && peek() !== '}') {
        const t = next();
        if (t !== 'rpc') {
          skip();
          continue;
        }
        const method = next();
        const input = typeOf();
        next(); // returns
        const output = typeOf();
        if (peek() === '{') {
          skip();
        } else {
          next(); // ;
        }
        methods.push({
          name: method,
          input: input.type,
          output: output.type,
          isClientStream: input.isStream,
          isServerStream: output.isStream,
        });
      }
      next(); // }
    };
    while (state.at < tokens.length) {
      const t = next();
      if (t === 'package') {
        state.package = next();
        skip();
      } else if (t === 'message') {
        messageOf('');
      } else if (t === 'enum') {
        enumOf('');
      } else if (t === 'service') {
        serviceOf();
      } else if (t !== ';') {
        skip();
      }
    }
    return {
      package: state.package,
      messages: state.messages,
      enums: state.enums,
      services: state.services,
    };
  }

  messageOf(proto: ProtoFile, type: string, scope = ''): ProtoFileMessage | undefined {
    const name = this._resolve(proto, type, scope, (n) => proto.messages.has(n));
    return name === undefined ? undefined : proto.messages.get(name);
  }

  isEnum(proto: ProtoFile, type: string, scope = ''): boolean {
    return this._resolve(proto, type, scope, (n) => proto.enums.has(n)) !== undefined;
  }

  /** The full name below the package that a type name stands for, when `has` knows it. */
  private _resolve(
    proto: ProtoFile,
    type: string,
    scope: string,
    has: (name: string) => boolean,
  ): string | undefined {
    const below =
      proto.package !== '' && type.startsWith(`${proto.package}.`)
        ? type.slice(proto.package.length + 1)
        : type;
    const parts = scope === '' ? [] : scope.split('.');
    for (let length = parts.length; length >= 0; length--) {
      const candidate = [...parts.slice(0, length), below].join('.');
      if (has(candidate)) {
        return candidate;
      }
    }
    return undefined;
  }
}

/** Reads `.proto` files for the editor. */
export const protoFiles: ProtoFiles = new ProtoFilesImpl();
