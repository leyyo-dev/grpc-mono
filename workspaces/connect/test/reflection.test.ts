import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import { create, fromBinary, type MessageInitShape } from '@bufbuild/protobuf';
import { FileDescriptorProtoSchema } from '@bufbuild/protobuf/wkt';
import { provider, testResets } from '@leyyo/core';
import {
  GrpcClient,
  type GrpcClientProvider,
  grpcServer,
  type GrpcServerProvider,
  ServerReflection,
  ServerReflectionRequestSchema,
  type ServerReflectionResponse,
} from '@leyyo/grpc';
// The suite's controller of SuiteService joins every server this file starts.
import '@leyyo/grpc/testing';
import { ConnectClientProvider, ConnectServerProvider } from '@leyyo/grpc-connect';
import { GrpcJsClientProvider, GrpcJsServerProvider } from '@leyyo/grpc-grpcjs';

afterEach(async () => {
  await grpcServer.close();
  await testResets.$testRun();
  provider.$testClear('grpc-server');
  provider.$testClear('grpc-client');
});

/** The requests as a stream. */
async function* toAsync<T>(items: readonly T[]): AsyncIterable<T> {
  for (const item of items) {
    await Promise.resolve();
    yield item;
  }
}

const SERVICE = 'leyyo.grpc.suite.SuiteService';
type Request = NonNullable<
  MessageInitShape<typeof ServerReflectionRequestSchema>['messageRequest']
>;

/** Starts a server and asks its reflection service the requests, in one stream. */
async function ask(
  server: (reflection: boolean) => GrpcServerProvider,
  client: () => GrpcClientProvider,
  reflection: boolean,
  requests: readonly Request[],
): Promise<ServerReflectionResponse[]> {
  server(reflection);
  client();
  grpcServer.mount();
  const address = await grpcServer.listen();
  const reflector = GrpcClient.create('reflection')
    .service(ServerReflection)
    .target(`127.0.0.1:${String(address?.port)}`)
    .options({ timeoutMs: 5_000 })
    .attach();
  const send = requests.map((messageRequest) =>
    create(ServerReflectionRequestSchema, { messageRequest }),
  );
  const answers: ServerReflectionResponse[] = [];
  for await (const answer of reflector.callBidiStream('serverReflectionInfo', toAsync(send))) {
    answers.push(answer);
  }
  return answers;
}

const pairs: readonly [
  string,
  (reflection: boolean) => GrpcServerProvider,
  () => GrpcClientProvider,
][] = [
  [
    'grpc-js',
    (reflection) =>
      GrpcJsServerProvider.create().grpc({ port: 0, host: '127.0.0.1', reflection }).attach(),
    () => GrpcJsClientProvider.create().attach(),
  ],
  [
    'connect',
    (reflection) =>
      ConnectServerProvider.create().grpc({ port: 0, host: '127.0.0.1', reflection }).attach(),
    () => ConnectClientProvider.create().attach(),
  ],
];

for (const [index, [tech, server, client]] of pairs.entries()) {
  const suite = index + 1;

  describe(`[9.${String(suite)}] server reflection of ${tech}`, () => {
    test(`[9.${String(suite)}.1] lists the services and gives the file of a symbol with its dependencies`, async () => {
      const [list, file, missing] = await ask(server, client, true, [
        { case: 'listServices', value: '' },
        { case: 'fileContainingSymbol', value: `${SERVICE}.GetOrder` },
        { case: 'fileContainingSymbol', value: 'no.such.Thing' },
      ]);
      const names =
        list?.messageResponse.case === 'listServicesResponse'
          ? list.messageResponse.value.service.map((s) => s.name)
          : [];
      testMatch.same(
        names,
        testMatch.someOf([
          SERVICE,
          'grpc.health.v1.Health',
          'grpc.reflection.v1.ServerReflection',
          'grpc.reflection.v1alpha.ServerReflection',
        ]),
      );
      const files =
        file?.messageResponse.case === 'fileDescriptorResponse'
          ? file.messageResponse.value.fileDescriptorProto.map(
              (b) => fromBinary(FileDescriptorProtoSchema, b).name,
            )
          : [];
      assert.equal(files[0], 'leyyo/grpc/suite/suite.proto');
      assert.equal(missing?.messageResponse.case, 'errorResponse');
    });

    test(`[9.${String(suite)}.2] off by default: the reflection service is not served`, async () => {
      await assert.rejects(ask(server, client, false, [{ case: 'listServices', value: '' }]));
    });
  });
}
