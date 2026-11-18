// The editor entry of @leyyo/grpc, loaded by @leyyo/cli-ts through "leyyo": { "editor" } of the
// package.json. It runs inside the editor's tsserver: no import of the package's runtime (no guard,
// no @leyyo/core), only the AST it is given and the .proto files it reads.
export { grpcEditor as editor } from './grpc-editor.ts';
