import type { Message } from '@bufbuild/protobuf';
import type { GrpcFailure } from './status.ts';

/**
 * The messages of a stream, as servers write them and clients read them. Iterating never
 * throws: a stream that ended with an error ends early, and `failure` says why.
 */
export interface GrpcStream extends AsyncIterable<Message> {
  /** Set when the stream ended with an error; read it after the iteration. */
  readonly failure: GrpcFailure | undefined;
}
