import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { editorEntries } from '@leyyo/cli-ts';
import { editor } from '@leyyo/grpc/editor';
import { editorServiceOf, findingsOf } from './editor-service.ts';

const LEYYO_DIAGNOSTIC_CODE = 97000;

const PROTO = [
  '// The rentals of the e-bike fleet.',
  'syntax = "proto3";',
  '',
  'package velo.rentals.v1;',
  '',
  'import "google/protobuf/timestamp.proto";',
  '',
  'service RentalService {',
  '  rpc GetRental(RentalId) returns (Rental);',
  '  rpc WatchRentals(RentalId) returns (Rental);',
  '  rpc EndRental(RentalId) returns (Rental) { option deprecated = true; }',
  '}',
  '',
  'message RentalId { int64 rental_id = 1; }',
  '',
  'message Rental {',
  '  int64 id = 1;',
  '  string days = 2;',
  '  repeated Line lines = 3;',
  '  google.protobuf.Timestamp started_at = 4;',
  '  string bike_id = 5;',
  '  message Line {',
  '    string sku = 1; /* a part */',
  '    uint32 quantity = 2;',
  '  }',
  '}',
  '',
].join('\n');

const CODE_FIRST = [
  "import { Field, Input, Output } from '@leyyo/core';",
  "import { GrpcApi, Rpc, rpcContract } from '@leyyo/grpc';",
  '',
  'export class RentalIdDto {',
  "  @Field('leyyo.core.Integer') rentalId!: number;",
  '}',
  '',
  'export class LineDto {',
  "  @Field('leyyo.core.PlainText') sku!: string;",
  "  @Field('number') quantity!: number;",
  '}',
  '',
  'export class RentalDto {',
  "  @Field('leyyo.core.Integer') id!: number;",
  "  @Field('leyyo.core.Integer') days!: number;",
  "  @Field('List<velo.rentals.LineDto>') lines!: LineDto[];",
  "  @Field('date') startedAt!: Date;",
  "  @Field('leyyo.core.PlainText | undefined') note?: string;",
  '}',
  '',
  "@GrpcApi('velo.rentals.v1.RentalService')",
  'export class RentalApi {',
  '  @Rpc()',
  '  @Input(RentalIdDto)',
  '  @Output(RentalDto)',
  '  getRental(input: RentalIdDto): Promise<RentalDto> {',
  '    return rpcContract(input);',
  '  }',
  '',
  "  @Rpc({ stream: 'server' })",
  '  @Input(RentalIdDto)',
  '  @Output(RentalIdDto)',
  '  watchRentals(input: RentalIdDto): AsyncIterable<RentalDto> {',
  '    return rpcContract(input);',
  '  }',
  '',
  '  @Rpc()',
  '  returnBike(input: unknown): Promise<void> {',
  '    return rpcContract(input);',
  '  }',
  '}',
  '',
].join('\n');

const AGAIN = '; npm run test:fix writes the .proto again';
const AT = 'proto/velo/rentals/v1/rental_service.proto';

// `proto-file.ts` is internal: its test runs on the sources only; see CONTRIBUTING.md.
const IS_DIST = process.env['LEYYO_TEST_MODE'] === 'dist';

describe('.proto files', () => {
  test.skipIf(IS_DIST)(
    '[grpc-t70] reads the package, nested messages, oneofs, maps, enums and streams',
    async () => {
      const { protoFiles } = await import('../src/editor/proto-file.ts');
      const proto = protoFiles.parse(
        [
          'syntax = "proto3";',
          'package velo.fleet.v1;',
          'option java_multiple_files = true;',
          'enum Battery { BATTERY_UNSPECIFIED = 0; BATTERY_FULL = 1; }',
          'message Bike {',
          '  map<string, Battery> cells = 1;',
          '  optional string label = 2;',
          '  oneof where { string dock = 3; Spot spot = 4; }',
          '  reserved 9;',
          '  message Spot { double lat = 1; }',
          '}',
          'service Fleet { rpc Track(stream Bike) returns (stream .velo.fleet.v1.Bike); }',
        ].join('\n'),
      );
      assert.equal(proto.package, 'velo.fleet.v1');
      assert.deepEqual([...proto.enums], ['Battery']);
      assert.deepEqual(
        proto.messages.get('Bike')?.fields.map((f) => [f.local, f.label, f.type, f.oneof]),
        [
          ['cells', 'map', 'Battery', undefined],
          ['label', 'optional', 'string', undefined],
          ['dock', 'single', 'string', 'where'],
          ['spot', 'single', 'Spot', 'where'],
        ],
      );
      assert.equal(protoFiles.messageOf(proto, 'Spot', 'Bike')?.name, 'Bike.Spot');
      assert.equal(protoFiles.messageOf(proto, 'velo.fleet.v1.Bike')?.name, 'Bike');
      assert.equal(protoFiles.isEnum(proto, 'Battery', 'Bike'), true);
      assert.deepEqual(proto.services.get('Fleet'), [
        {
          name: 'Track',
          input: 'Bike',
          output: 'velo.fleet.v1.Bike',
          isClientStream: true,
          isServerStream: true,
        },
      ]);
    },
  );
});

describe('gRPC editor', () => {
  test('[grpc-t71] compares a code-first contract with the .proto its test writes', () => {
    const service = editorServiceOf({ 'src/rental.grpc-api.ts': CODE_FIRST, [AT]: PROTO });
    assert.deepEqual(findingsOf(editor, service, 'src/rental.grpc-api.ts'), [
      `leyyo.grpc.stream: WatchRentals streams 'server' here and 'none' in ${AT}${AGAIN}`,
      `leyyo.grpc.message: the output of WatchRentals is Rental in ${AT}, not RentalIdDto${AGAIN}`,
      `leyyo.grpc.method: ReturnBike is not a method of velo.rentals.v1.RentalService in ${AT}${AGAIN}`,
      `leyyo.grpc.method: ${AT} has the method EndRental, which RentalApi does not${AGAIN}`,
      `leyyo.grpc.field-type: RentalDto.days is leyyo.core.Integer here and string in ${AT}${AGAIN}`,
      `leyyo.grpc.field: RentalDto.note is not a field of Rental in ${AT}${AGAIN}`,
      `leyyo.grpc.field: RentalDto has no field bikeId (string bike_id = 5 of Rental in ${AT})${AGAIN}`,
      `leyyo.grpc.field-type: LineDto.quantity is number here and uint32 in ${AT}${AGAIN}`,
    ]);
    // The .proto is written from the contract, so nothing is fixed in the contract.
    const at = service.at('src/rental.grpc-api.ts', 'note?');
    assert.deepEqual(
      editor.fixes?.(service.contextOf('src/rental.grpc-api.ts'), { start: at, length: 4 }, [
        LEYYO_DIAGNOSTIC_CODE,
      ]),
      [],
    );
  });

  test('[grpc-t72] warns when the .proto of a code-first contract is not written yet', () => {
    const service = editorServiceOf({ 'src/rental.grpc-api.ts': CODE_FIRST });
    assert.deepEqual(findingsOf(editor, service, 'src/rental.grpc-api.ts'), [
      `leyyo.grpc.proto: velo.rentals.v1.RentalService has no .proto at ${AT}; npm run test:fix writes it`,
    ]);
    const other = editorServiceOf({
      'src/rental.grpc-api.ts': CODE_FIRST,
      [AT]: 'syntax = "proto3";\npackage velo.rentals.v1;\nservice Other {}\n',
    });
    assert.deepEqual(findingsOf(editor, other, 'src/rental.grpc-api.ts'), [
      `leyyo.grpc.proto: ${AT} declares no service velo.rentals.v1.RentalService${AGAIN}`,
    ]);
  });

  test('[grpc-t73] checks the DTOs of a bound contract in their own files, with fixes', () => {
    const dto = [
      "import { Field } from '@leyyo/core';",
      '',
      'export class RentalDto {',
      "  @Field('leyyo.core.Integer') id!: number;",
      "  @Field('leyyo.core.PlainText') days!: string;",
      "  @Field('List<velo.rentals.RentalLineDto>') lines!: RentalLineDto[];",
      "  @Field('date') startedAt!: Date;",
      "  @Field('leyyo.core.PlainText') colour!: string;",
      '}',
      '',
      'export class RentalLineDto {',
      "  @Field('leyyo.core.PlainText') sku!: string;",
      '}',
      '',
      'export class RentalIdDto {',
      "  @Field('leyyo.core.Integer') rentalId!: number;",
      '}',
      '',
    ].join('\n');
    const service = editorServiceOf({
      [AT]: PROTO,
      'src/gen/velo/rentals/v1/rental_service_pb.ts': [
        '// @generated by protoc-gen-es v2.17.0 with parameter "target=ts,import_extension=ts"',
        '// @generated from file velo/rentals/v1/rental_service.proto (package velo.rentals.v1, syntax proto3)',
        'export const RentalService = {};',
        '',
      ].join('\n'),
      'src/rental.dto.ts': dto,
      'src/rental.grpc-api.ts': [
        "import { Input, Output } from '@leyyo/core';",
        "import { GrpcApi, Rpc, rpcContract } from '@leyyo/grpc';",
        "import { RentalService } from './gen/velo/rentals/v1/rental_service_pb.ts';",
        "import { RentalDto, RentalIdDto } from './rental.dto.ts';",
        '',
        "@GrpcApi('velo.rentals.v1.RentalService', { service: RentalService })",
        'export class RentalApi {',
        '  @Rpc()',
        '  @Input(RentalIdDto)',
        '  @Output(RentalDto)',
        '  getRental(input: RentalIdDto): Promise<RentalDto> {',
        '    return rpcContract(input);',
        '  }',
        '}',
        '',
      ].join('\n'),
    });
    const again = '; leyyo generate grpc-api --from-proto writes the contract again';
    assert.deepEqual(findingsOf(editor, service, 'src/rental.grpc-api.ts'), [
      `leyyo.grpc.method: ${AT} has the method WatchRentals, which RentalApi does not${again}`,
      `leyyo.grpc.method: ${AT} has the method EndRental, which RentalApi does not${again}`,
    ]);
    const context = service.contextOf('src/rental.grpc-api.ts');
    assert.deepEqual(
      editor.diagnostics?.(context).map((d) => d.severity),
      ['suggestion', 'suggestion'],
    );
    assert.deepEqual(findingsOf(editor, service, 'src/rental.dto.ts'), [
      `leyyo.grpc.field: RentalDto.colour is not a field of Rental in ${AT}${again}`,
      `leyyo.grpc.field: RentalDto has no field bikeId (string bike_id = 5 of Rental in ${AT})${again}`,
      `leyyo.grpc.field: RentalLineDto has no field quantity (uint32 quantity = 2 of Rental.Line in ${AT})${again}`,
    ]);
    const fixesAt = (text: string, length: number): string[] =>
      (
        editor.fixes?.(
          service.contextOf('src/rental.dto.ts'),
          { start: service.at('src/rental.dto.ts', text), length },
          [LEYYO_DIAGNOSTIC_CODE],
        ) ?? []
      ).map((f) => {
        const [edit] = f.changes[0]?.edits ?? [];
        return `${f.description}: ${String(edit?.start)}+${String(edit?.length)} ${JSON.stringify(edit?.newText)}`;
      });
    const lineOf = (text: string): number => dto.lastIndexOf('\n', dto.indexOf(text)) + 1;
    assert.deepEqual(fixesAt('colour', 6), [
      `Remove the field colour, which the .proto does not have: ${String(lineOf('colour'))}+50 ""`,
    ]);
    assert.deepEqual(fixesAt('RentalDto {', 9), [
      `Add the field bikeId of the .proto: ${String(dto.indexOf('\n}') + 1)}+0 "  @Field('leyyo.core.PlainText') bikeId!: string;\\n"`,
    ]);
    assert.deepEqual(fixesAt('RentalLineDto {', 13), [
      `Add the field quantity of the .proto: ${String(dto.indexOf('\n}', dto.indexOf('RentalLineDto {')) + 1)}+0 "  @Field('leyyo.core.Integer') quantity!: number;\\n"`,
    ]);
  });

  test('[grpc-t74] leaves a bound contract alone when its .proto is not in the package', () => {
    const service = editorServiceOf({
      'src/api.ts': [
        "import { GrpcApi, Rpc, rpcContract } from '@leyyo/grpc';",
        'const RentalService = {};',
        "@GrpcApi('velo.rentals.v1.RentalService', { service: RentalService })",
        'export class RentalApi {',
        '  @Rpc() getRental(input: unknown): Promise<unknown> { return rpcContract(input); }',
        '}',
        '',
      ].join('\n'),
      'src/other.dto.ts':
        "import { Field } from '@leyyo/core';\nexport class OtherDto { @Field('string') a!: string; }\n",
    });
    assert.deepEqual(findingsOf(editor, service, 'src/api.ts'), []);
    assert.deepEqual(findingsOf(editor, service, 'src/other.dto.ts'), []);
  });

  test('[grpc-t75] is declared for @leyyo/cli-ts in the package.json of @leyyo/grpc', () => {
    const connect = fileURLToPath(new URL('../../connect', import.meta.url));
    const found = editorEntries.declared(connect).find((e) => e.pkg === '@leyyo/grpc');
    assert.equal(found?.file.replaceAll(path.sep, '/').endsWith('/dist/editor/index.js'), true);
    assert.equal(editor.name, '@leyyo/grpc');
  });
});
