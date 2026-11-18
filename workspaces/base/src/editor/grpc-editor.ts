import path from 'node:path';
import type ts from 'typescript';
import type {
  EditorContext,
  EditorDiagnostic,
  EditorEdit,
  EditorEntry,
  EditorFix,
  EditorSpan,
  TypeScript,
} from '@leyyo/cli-ts';
import {
  protoFiles,
  type ProtoFile,
  type ProtoFileField,
  type ProtoFileMessage,
  type ProtoFileMethod,
} from './proto-file.ts';

/** The code of the diagnostics of the editor entries (`LEYYO_DIAGNOSTIC_CODE` of `@leyyo/cli-ts`). */
const LEYYO_DIAGNOSTIC_CODE = 97000;

const GRPC_MODULE = '@leyyo/grpc';
const CORE_MODULE = '@leyyo/core';
const EMPTY = 'google.protobuf.Empty';
const TIMESTAMP = 'google.protobuf.Timestamp';

/** The rules of the gRPC diagnostics. */
const RULES = {
  /** The `.proto` of a contract, or its service in it, is missing. */
  proto: 'leyyo.grpc.proto',
  /** A method on one side only. */
  method: 'leyyo.grpc.method',
  /** A method that streams on one side and not on the other. */
  stream: 'leyyo.grpc.stream',
  /** An input or output DTO that is not the message of the `.proto`. */
  message: 'leyyo.grpc.message',
  /** A field on one side only. */
  field: 'leyyo.grpc.field',
  /** A field of another type on each side. */
  fieldType: 'leyyo.grpc.field-type',
} as const;

/** The integer scalars of protobuf: `leyyo.core.Integer` (or `bigint`) in a DTO. */
const INTEGERS = new Set([
  'int32',
  'int64',
  'uint32',
  'uint64',
  'sint32',
  'sint64',
  'fixed32',
  'fixed64',
  'sfixed32',
  'sfixed64',
]);

/** What a value is on the wire, as both sides can say it. */
type WireKind = 'string' | 'double' | 'integer' | 'bool' | 'timestamp' | 'bytes' | 'enum' | 'named';

/** The type of a field: its kind, a name for `named`, and whether it repeats or maps. */
interface WireType {
  readonly kind: WireKind;
  /** The DTO class or message name of a `named` type. */
  readonly name?: string;
  readonly label: 'single' | 'repeated' | 'map';
}

/** A finding, with where it is and the fix it may have. */
interface Finding extends EditorDiagnostic {
  readonly file: string;
  readonly fix?: EditorFix;
}

/** A `@GrpcApi` class of the program. */
interface Contract {
  readonly node: ts.ClassDeclaration;
  readonly name: ts.StringLiteralLike;
  /** `orders.v1.OrderService`. */
  readonly service: string;
  /** Bound to the service of another `.proto` (`{ service }`): the `.proto` is the truth. */
  readonly isBound: boolean;
  /** The identifier of `{ service: OrderService }`. */
  readonly bound: ts.Expression | undefined;
}

/** The `.proto` scalars a DTO type writes, for the fields a fix adds. */
const FIX_TYPES: Readonly<Record<string, readonly [string, string]>> = {
  string: ['leyyo.core.PlainText', 'string'],
  bool: ['boolean', 'boolean'],
  double: ['number', 'number'],
  float: ['number', 'number'],
  [TIMESTAMP]: ['date', 'Date'],
  ...Object.fromEntries([...INTEGERS].map((i) => [i, ['leyyo.core.Integer', 'number'] as const])),
};

/**
 * The editor features of `@leyyo/grpc`, loaded by `@leyyo/cli-ts`: a gRPC contract in TypeScript
 * (`@GrpcApi`, `@Rpc`, `@Input` and `@Output` DTOs with their `@Field`s) compared with its
 * `.proto`, read through node fs:
 * - a code-first contract (`@GrpcApi('orders.v1.OrderService', { numbers })`) with
 *   `proto/orders/v1/order_service.proto`, which its test writes: a difference means the `.proto`
 *   is behind the contract (`npm run test:fix`);
 * - a contract bound to another `.proto` (`@GrpcApi(name, { service })`) with the `.proto` named in
 *   the header of the generated service (`@generated from file …`), below `proto/`: the `.proto` is
 *   the truth, so a field it has and the DTO lacks gets a fix that adds it, and one only the DTO has
 *   a fix that removes it.
 *
 * It warns on a method, a message or a field missing on one side or of another type
 * (`leyyo.grpc.method`, `.stream`, `.message`, `.field`, `.field-type`) and on a missing `.proto`
 * of a code-first contract (`leyyo.grpc.proto`); the findings on a DTO show in the DTO's file.
 */
class GrpcEditorImpl implements EditorEntry {
  readonly name = GRPC_MODULE;

  diagnostics(context: EditorContext): readonly EditorDiagnostic[] {
    return this._findings(context).map((f) => ({
      rule: f.rule,
      message: f.message,
      severity: f.severity,
      start: f.start,
      length: f.length,
    }));
  }

  fixes(context: EditorContext, span: EditorSpan, codes: readonly number[]): readonly EditorFix[] {
    if (!codes.includes(LEYYO_DIAGNOSTIC_CODE)) {
      return [];
    }
    return this._findings(context).flatMap((f) =>
      f.fix !== undefined && this._overlaps(f, span) ? [f.fix] : [],
    );
  }

  /** The findings in the file of the context: of its contracts, and of the DTOs they reach. */
  private _findings(context: EditorContext): Finding[] {
    const { ts, sourceFile, program, pkg } = context;
    if (pkg === undefined || sourceFile.isDeclarationFile) {
      return [];
    }
    const files = sourceFile.text.includes('GrpcApi')
      ? [sourceFile]
      : sourceFile.text.includes('@Field')
        ? program
            .getSourceFiles()
            .filter(
              (f) =>
                !f.isDeclarationFile &&
                f.fileName.startsWith(`${pkg.dir}/`) &&
                !f.fileName.includes('/node_modules/') &&
                f.text.includes('GrpcApi'),
            )
        : [];
    const found: Finding[] = [];
    const checker = program.getTypeChecker();
    for (const file of files) {
      for (const contract of this._contracts(ts, file)) {
        found.push(...this._compare(context, checker, contract));
      }
    }
    const own = found.filter((f) => f.file === sourceFile.fileName);
    // A DTO reached by two methods is compared twice; one finding per place and rule.
    const seen = new Set<string>();
    return own.filter((f) => {
      const key = `${String(f.start)}:${f.rule}:${f.message}`;
      return seen.has(key) ? false : (seen.add(key), true);
    });
  }

  /** The `@GrpcApi` classes of a file. */
  private _contracts(ts: TypeScript, sourceFile: ts.SourceFile): Contract[] {
    const names = this._importsOf(ts, sourceFile, GRPC_MODULE);
    const found: Contract[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isClassDeclaration(node)) {
        for (const d of ts.getDecorators(node) ?? []) {
          const call = d.expression;
          if (
            ts.isCallExpression(call) &&
            ts.isIdentifier(call.expression) &&
            names.get(call.expression.text) === 'GrpcApi'
          ) {
            const [name, options] = call.arguments;
            const bound = this._option(ts, options, 'service');
            if (name !== undefined && ts.isStringLiteralLike(name)) {
              found.push({ node, name, service: name.text, isBound: bound !== undefined, bound });
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return found;
  }

  /** The findings of one contract against its `.proto`. */
  private _compare(context: EditorContext, checker: ts.TypeChecker, contract: Contract): Finding[] {
    const { ts, program, pkg } = context;
    const sourceFile = contract.node.getSourceFile();
    const at = (node: ts.Node): EditorSpan & { readonly file: string } => ({
      file: node.getSourceFile().fileName,
      start: node.getStart(node.getSourceFile()),
      length: node.getWidth(node.getSourceFile()),
    });
    const dot = contract.service.lastIndexOf('.');
    const packageName = contract.service.slice(0, Math.max(0, dot));
    const serviceName = contract.service.slice(dot + 1);
    const protoPath = this._protoPathOf(context, checker, contract, packageName, serviceName);
    const proto = protoPath === undefined ? undefined : protoFiles.read(protoPath);
    const relative = protoPath === undefined ? '' : path.relative(pkg?.dir ?? '', protoPath);
    const behind = contract.isBound
      ? `; leyyo generate grpc-api --from-proto writes the contract again`
      : '; npm run test:fix writes the .proto again';
    if (proto === undefined) {
      return contract.isBound
        ? []
        : [
            {
              ...at(contract.name),
              rule: RULES.proto,
              severity: 'warning',
              message: `${contract.service} has no .proto at ${relative}; npm run test:fix writes it`,
            },
          ];
    }
    const methods = proto.package === packageName ? proto.services.get(serviceName) : undefined;
    if (methods === undefined) {
      return [
        {
          ...at(contract.name),
          rule: RULES.proto,
          severity: 'warning',
          message: `${relative} declares no service ${contract.service}${behind}`,
        },
      ];
    }
    const found: Finding[] = [];
    const grpc = this._importsOf(ts, sourceFile, GRPC_MODULE);
    const core = this._importsOf(ts, sourceFile, CORE_MODULE);
    const pairs: [ts.ClassDeclaration, ProtoFileMessage][] = [];
    const own = new Set<string>();
    for (const member of contract.node.members) {
      const decorators = ts.canHaveDecorators(member) ? (ts.getDecorators(member) ?? []) : [];
      const rpc = decorators.find((d) => this._called(ts, d, grpc) === 'Rpc');
      if (rpc === undefined || member.name === undefined || !ts.isIdentifier(member.name)) {
        continue;
      }
      const name = member.name.text.charAt(0).toUpperCase() + member.name.text.slice(1);
      own.add(name);
      const method = methods.find((m) => m.name === name);
      if (method === undefined) {
        found.push({
          ...at(member.name),
          rule: RULES.method,
          severity: 'warning',
          message: `${name} is not a method of ${contract.service} in ${relative}${behind}`,
        });
        continue;
      }
      const stream = this._streamOf(ts, rpc);
      const protoStream = this._protoStreamOf(method);
      if (stream !== undefined && stream !== protoStream) {
        found.push({
          ...at(rpc),
          rule: RULES.stream,
          severity: 'warning',
          message: `${name} streams '${stream}' here and '${protoStream}' in ${relative}${behind}`,
        });
      }
      for (const [io, type] of [
        ['Input', method.input],
        ['Output', method.output],
      ] as const) {
        const arg = decorators.find((d) => this._called(ts, d, core) === io);
        const expression =
          arg !== undefined && ts.isCallExpression(arg.expression)
            ? arg.expression.arguments[0]
            : undefined;
        const cls = expression === undefined ? undefined : this._classOf(ts, checker, expression);
        const message = protoFiles.messageOf(proto, type);
        if (expression === undefined || cls === undefined) {
          if (expression === undefined && type !== EMPTY) {
            found.push({
              ...at(member.name),
              rule: RULES.message,
              severity: 'warning',
              message: `${name} has no @${io}; its ${io.toLowerCase()} is ${type} in ${relative}${behind}`,
            });
          }
          continue;
        }
        if (message === undefined || !this._isNamed(cls.name?.text ?? '', message.name)) {
          found.push({
            ...at(expression),
            rule: RULES.message,
            severity: 'warning',
            message: `the ${io.toLowerCase()} of ${name} is ${type} in ${relative}, not ${cls.name?.text ?? 'this class'}${behind}`,
          });
          continue;
        }
        pairs.push([cls, message]);
      }
    }
    for (const method of methods) {
      if (!own.has(method.name)) {
        found.push({
          ...at(contract.name),
          rule: RULES.method,
          // A bound contract may serve a part of the service; the others answer UNIMPLEMENTED.
          severity: contract.isBound ? 'suggestion' : 'warning',
          message: `${relative} has the method ${method.name}, which ${contract.node.name?.text ?? 'the contract'} does not${behind}`,
        });
      }
    }
    const classes = this._classesOf(ts, program, pkg?.dir ?? '');
    const done = new Set<string>();
    for (let next = pairs.pop(); next !== undefined; next = pairs.pop()) {
      const [cls, message] = next;
      const key = `${cls.getSourceFile().fileName}#${cls.name?.text ?? ''}#${message.name}`;
      if (done.has(key)) {
        continue;
      }
      done.add(key);
      found.push(
        ...this._compareFields(ts, cls, message, proto, contract, relative, behind, classes, pairs),
      );
    }
    return found;
  }

  /** The fields of a DTO against those of its message. */
  private _compareFields(
    ts: TypeScript,
    cls: ts.ClassDeclaration,
    message: ProtoFileMessage,
    proto: ProtoFile,
    contract: Contract,
    relative: string,
    behind: string,
    classes: ReadonlyMap<string, ts.ClassDeclaration>,
    pairs: [ts.ClassDeclaration, ProtoFileMessage][],
  ): Finding[] {
    const sourceFile = cls.getSourceFile();
    const file = sourceFile.fileName;
    const core = this._importsOf(ts, sourceFile, CORE_MODULE);
    const fields = new Map<
      string,
      { readonly node: ts.PropertyDeclaration; readonly type: string | undefined }
    >();
    for (const member of cls.members) {
      const field = ts.canHaveDecorators(member)
        ? (ts.getDecorators(member) ?? []).find((d) => this._called(ts, d, core) === 'Field')
        : undefined;
      if (
        field === undefined ||
        !ts.isPropertyDeclaration(member) ||
        !ts.isIdentifier(member.name) ||
        !ts.isCallExpression(field.expression)
      ) {
        continue;
      }
      const [type] = field.expression.arguments;
      fields.set(member.name.text, {
        node: member,
        type: type !== undefined && ts.isStringLiteralLike(type) ? type.text : undefined,
      });
    }
    if (fields.size === 0) {
      // A DTO of `@Infer` or of a shape: its fields are not written here.
      return [];
    }
    const clsName = cls.name?.text ?? 'the DTO';
    const found: Finding[] = [];
    for (const [local, field] of fields) {
      const protoField = message.fields.find((f) => f.local === local);
      const span = {
        file,
        start: field.node.name.getStart(sourceFile),
        length: field.node.name.getWidth(sourceFile),
      };
      if (protoField === undefined) {
        found.push({
          ...span,
          rule: RULES.field,
          severity: 'warning',
          message: `${clsName}.${local} is not a field of ${message.name} in ${relative}${behind}`,
          ...(contract.isBound ? { fix: this._removeFix(sourceFile, field.node, local) } : {}),
        });
        continue;
      }
      const ours = field.type === undefined ? undefined : this._dtoType(field.type);
      const theirs = this._protoType(proto, protoField, message.name);
      if (ours === undefined) {
        continue;
      }
      if (!this._fits(ours, theirs, classes)) {
        found.push({
          ...span,
          rule: RULES.fieldType,
          severity: 'warning',
          message: `${clsName}.${local} is ${field.type ?? ''} here and ${this._protoText(protoField)} in ${relative}${behind}`,
        });
        continue;
      }
      const target = ours.name === undefined ? undefined : classes.get(ours.name);
      const inner = protoFiles.messageOf(proto, protoField.type, message.name);
      if (theirs.kind === 'named' && target !== undefined && inner !== undefined) {
        pairs.push([target, inner]);
      }
    }
    for (const protoField of message.fields) {
      if (fields.has(protoField.local)) {
        continue;
      }
      const fix = contract.isBound ? this._addFix(sourceFile, cls, protoField) : undefined;
      found.push({
        file,
        start: (cls.name ?? cls).getStart(sourceFile),
        length: (cls.name ?? cls).getWidth(sourceFile),
        rule: RULES.field,
        severity: 'warning',
        message: `${clsName} has no field ${protoField.local} (${this._protoText(protoField)} ${protoField.name} = ${String(protoField.number)} of ${message.name} in ${relative})${behind}`,
        ...(fix === undefined ? {} : { fix }),
      });
    }
    return found;
  }

  /** Whether a DTO type and a `.proto` type say the same. */
  private _fits(
    ours: WireType,
    theirs: WireType,
    classes: ReadonlyMap<string, ts.ClassDeclaration>,
  ): boolean {
    if (ours.label !== theirs.label) {
      return false;
    }
    if (ours.kind === 'named') {
      if (theirs.kind === 'enum') {
        return true;
      }
      if (theirs.kind === 'named') {
        return this._isNamed(ours.name ?? '', theirs.name ?? '');
      }
      // A name that is no DTO of the package is a format (`leyyo.rule.IsUuid`); it is not told.
      return !classes.has(ours.name ?? '');
    }
    return ours.kind === theirs.kind;
  }

  /** The wire type of a type of `@Field('…')`; `undefined` for one that is not told (`unknown`). */
  private _dtoType(text: string): WireType | undefined {
    const parts = text
      .split('|')
      .map((p) => p.trim())
      .filter((p) => p !== 'undefined' && p !== 'null');
    if (parts.length > 1) {
      return parts.every((p) => /^'[^']*'$/.test(p))
        ? { kind: 'enum', label: 'single' }
        : undefined;
    }
    const [only = ''] = parts;
    const list = /^(?:List|Array|Set)<(.+)>$/.exec(only) ?? /^(.+)\[\]$/.exec(only);
    const map = /^(?:Map|Record)<[^,]+,\s*(.+)>$/.exec(only);
    const item = list?.[1] ?? map?.[1] ?? only;
    const label = list !== null ? 'repeated' : map !== null ? 'map' : 'single';
    const scalars: Readonly<Record<string, WireKind>> = {
      string: 'string',
      'leyyo.core.PlainText': 'string',
      number: 'double',
      'leyyo.core.Integer': 'integer',
      bigint: 'integer',
      boolean: 'bool',
      date: 'timestamp',
    };
    const scalar = scalars[item];
    if (scalar !== undefined) {
      return { kind: scalar, label };
    }
    if (item === 'unknown' || item === 'object') {
      return undefined;
    }
    if (/^'[^']*'$/.test(item)) {
      return { kind: 'enum', label };
    }
    return { kind: 'named', name: item.split('.').pop() ?? item, label };
  }

  /** The wire type of a field of the `.proto`. */
  private _protoType(proto: ProtoFile, field: ProtoFileField, scope: string): WireType {
    const label = field.label === 'optional' ? 'single' : field.label;
    if (field.type === TIMESTAMP) {
      return { kind: 'timestamp', label };
    }
    if (INTEGERS.has(field.type)) {
      return { kind: 'integer', label };
    }
    const scalars: Readonly<Record<string, WireKind>> = {
      string: 'string',
      double: 'double',
      float: 'double',
      bool: 'bool',
      bytes: 'bytes',
    };
    const scalar = scalars[field.type];
    if (scalar !== undefined) {
      return { kind: scalar, label };
    }
    if (protoFiles.isEnum(proto, field.type, scope)) {
      return { kind: 'enum', label };
    }
    const message = protoFiles.messageOf(proto, field.type, scope);
    return { kind: 'named', name: message?.name ?? field.type, label };
  }

  /** How a field of the `.proto` reads: `repeated int64`, `map<string, Line>`. */
  private _protoText(field: ProtoFileField): string {
    switch (field.label) {
      case 'repeated':
        return `repeated ${field.type}`;
      case 'map':
        return `map<string, ${field.type}>`;
      case 'optional':
        return `optional ${field.type}`;
      case 'single':
        return field.type;
    }
  }

  /**
   * Whether a class stands for a message: its name, the message's name with `Dto` (`leyyo
   * generate grpc-api --from-proto`), nested names joined (`Order.Line` → `OrderLineDto`).
   */
  private _isNamed(cls: string, message: string): boolean {
    const flat = message.split('.').join('');
    const last = message.split('.').pop() ?? message;
    return [flat, `${flat}Dto`, last, `${last}Dto`].includes(cls);
  }

  /** The fix that adds a field of the `.proto` to the DTO, for a scalar or a list of them. */
  private _addFix(
    sourceFile: ts.SourceFile,
    cls: ts.ClassDeclaration,
    field: ProtoFileField,
  ): EditorFix | undefined {
    const types = FIX_TYPES[field.type];
    if (types === undefined || field.label === 'map') {
      return undefined;
    }
    const isOptional = field.label === 'optional' || field.oneof !== undefined;
    const [leyyo, tsType] = types;
    const type = field.label === 'repeated' ? `List<${leyyo}>` : leyyo;
    const line = isOptional
      ? `  @Field('${type} | undefined') ${field.local}?: ${tsType};\n`
      : `  @Field('${type}') ${field.local}!: ${field.label === 'repeated' ? `${tsType}[]` : tsType};\n`;
    const end = cls.getEnd() - 1;
    const lineStart = sourceFile.text.lastIndexOf('\n', end) + 1;
    const edit: EditorEdit = { start: lineStart, length: 0, newText: line };
    return {
      name: 'leyyo-grpc-add-field',
      description: `Add the field ${field.local} of the .proto`,
      changes: [{ file: sourceFile.fileName, edits: [edit] }],
    };
  }

  /** The fix that removes a field the `.proto` does not have, with its line. */
  private _removeFix(
    sourceFile: ts.SourceFile,
    node: ts.PropertyDeclaration,
    local: string,
  ): EditorFix {
    const text = sourceFile.text;
    const start = text.lastIndexOf('\n', node.getStart(sourceFile)) + 1;
    const newline = text.indexOf('\n', node.getEnd());
    const end = newline < 0 ? node.getEnd() : newline + 1;
    return {
      name: 'leyyo-grpc-remove-field',
      description: `Remove the field ${local}, which the .proto does not have`,
      changes: [
        { file: sourceFile.fileName, edits: [{ start, length: end - start, newText: '' }] },
      ],
    };
  }

  /**
   * The `.proto` of a contract: of a bound one, the file named in the header of its generated
   * service below `proto/`; of a code-first one, where its test writes it.
   */
  private _protoPathOf(
    context: EditorContext,
    checker: ts.TypeChecker,
    contract: Contract,
    packageName: string,
    serviceName: string,
  ): string | undefined {
    const { ts, pkg } = context;
    if (pkg === undefined) {
      return undefined;
    }
    if (contract.bound !== undefined) {
      const parent = contract.bound.parent;
      let symbol = ts.isShorthandPropertyAssignment(parent)
        ? checker.getShorthandAssignmentValueSymbol(parent)
        : checker.getSymbolAtLocation(contract.bound);
      if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) {
        symbol = checker.getAliasedSymbol(symbol);
      }
      const generated = symbol?.declarations?.[0]?.getSourceFile();
      const from =
        generated === undefined
          ? undefined
          : /@generated from file (\S+\.proto)/.exec(generated.text)?.[1];
      return from === undefined ? undefined : path.join(pkg.dir, 'proto', from);
    }
    const snake = serviceName
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/[^A-Za-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .toLowerCase();
    return path.join(pkg.dir, 'proto', ...packageName.split('.'), `${snake}.proto`);
  }

  /** `bidi`, `server`, `client` or `none` of a method of the `.proto`. */
  private _protoStreamOf(method: ProtoFileMethod): string {
    if (method.isClientStream && method.isServerStream) {
      return 'bidi';
    }
    return method.isServerStream ? 'server' : method.isClientStream ? 'client' : 'none';
  }

  /** The `stream` of `@Rpc({ stream })`; `none` without; `undefined` when it is not a literal. */
  private _streamOf(ts: TypeScript, rpc: ts.Decorator): string | undefined {
    const [options] = ts.isCallExpression(rpc.expression) ? rpc.expression.arguments : [];
    if (options === undefined) {
      return 'none';
    }
    const stream = this._option(ts, options, 'stream');
    if (stream === undefined) {
      return ts.isObjectLiteralExpression(options) ? 'none' : undefined;
    }
    return ts.isStringLiteralLike(stream) ? stream.text : undefined;
  }

  /** The classes of the package by name, to follow the DTOs a field names by FQN. */
  private _classesOf(
    ts: TypeScript,
    program: ts.Program,
    dir: string,
  ): ReadonlyMap<string, ts.ClassDeclaration> {
    const classes = new Map<string, ts.ClassDeclaration>();
    for (const file of program.getSourceFiles()) {
      if (
        file.isDeclarationFile ||
        !file.fileName.startsWith(`${dir}/`) ||
        file.fileName.includes('/node_modules/')
      ) {
        continue;
      }
      const visit = (node: ts.Node): void => {
        if (
          ts.isClassDeclaration(node) &&
          node.name !== undefined &&
          !classes.has(node.name.text)
        ) {
          classes.set(node.name.text, node);
        }
        ts.forEachChild(node, visit);
      };
      visit(file);
    }
    return classes;
  }

  /** The class an expression names, through imports. */
  private _classOf(
    ts: TypeScript,
    checker: ts.TypeChecker,
    node: ts.Node,
  ): ts.ClassDeclaration | undefined {
    let symbol = checker.getSymbolAtLocation(node);
    if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) {
      symbol = checker.getAliasedSymbol(symbol);
    }
    return symbol?.declarations?.find((d) => ts.isClassDeclaration(d));
  }

  /** The exported name of a decorator called directly, when `names` has it. */
  private _called(
    ts: TypeScript,
    decorator: ts.Decorator,
    names: ReadonlyMap<string, string>,
  ): string | undefined {
    const call = decorator.expression;
    return ts.isCallExpression(call) && ts.isIdentifier(call.expression)
      ? names.get(call.expression.text)
      : undefined;
  }

  /** The names a file imports from `module`: local name → exported name. */
  private _importsOf(
    ts: TypeScript,
    sourceFile: ts.SourceFile,
    module: string,
  ): ReadonlyMap<string, string> {
    const found = new Map<string, string>();
    for (const s of sourceFile.statements) {
      if (
        !ts.isImportDeclaration(s) ||
        !ts.isStringLiteral(s.moduleSpecifier) ||
        s.moduleSpecifier.text !== module
      ) {
        continue;
      }
      const bindings = s.importClause?.namedBindings;
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const e of bindings.elements) {
          found.set(e.name.text, (e.propertyName ?? e.name).text);
        }
      }
    }
    return found;
  }

  /** The value of a property of an object literal. */
  private _option(
    ts: TypeScript,
    value: ts.Expression | undefined,
    key: string,
  ): ts.Expression | undefined {
    if (value === undefined || !ts.isObjectLiteralExpression(value)) {
      return undefined;
    }
    for (const p of value.properties) {
      if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === key) {
        return p.initializer;
      }
      if (ts.isShorthandPropertyAssignment(p) && p.name.text === key) {
        return p.name;
      }
    }
    return undefined;
  }

  private _overlaps(a: EditorSpan, b: EditorSpan): boolean {
    return a.start <= b.start + b.length && b.start <= a.start + a.length;
  }
}

/** The editor features of `@leyyo/grpc`. */
export const grpcEditor: EditorEntry = new GrpcEditorImpl();
