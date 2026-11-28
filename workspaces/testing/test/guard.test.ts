import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/grpc-testing', () => import('@leyyo/grpc-testing'));
