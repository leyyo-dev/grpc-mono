import {
  type AnyClass,
  config,
  deployment,
  DeveloperError,
  developerTodos,
  developerWarnings,
  type Environment,
  type HandlerPlan,
  registry,
  settings,
  suppressions,
  WarningSettings,
} from '@leyyo/core';
import { GrpcServerConfig } from '../config/grpc-server.config.ts';
import { classOrigin } from './class-origin.ts';

/** A served method as `unsecuredMethods.check` looks at it. */
interface CheckedMethod {
  /** The `@GrpcController` class. */
  readonly cls: AnyClass;
  readonly member: string;
  /** The path of the method: `/orders.v1.OrderService/GetOrder`. */
  readonly path: string;
  /** The compiled handler, whose middleware is its chain (the app's, the class's, the method's). */
  readonly plan: Pick<HandlerPlan, 'middleware'>;
}

/** The environments where a method without security is closed; elsewhere it is a warning. */
const CLOSING_ENVIRONMENTS: readonly Environment[] = ['production', 'staging'];

/**
 * The check of a gRPC method without security, run once as the controllers are mounted
 * (common-1363), as `@leyyo/server` checks its routes: a handler none of whose middleware (the
 * app's of the `grpc` context, its class's, its method's) carries the `security` tag, and that has
 * no decorator tagged `opens-security` (`@Public` of `@leyyo/security`) on its method or its
 * class, is a `DeveloperWarning` (`leyyo.grpc.method.unsecured`), also written to `.TODO.md` on a
 * developer machine. In production and staging it is closed too: every call answers `INTERNAL`
 * with a developer error. The methods of Leyyo's own controllers (`classOrigin`)
 * are not checked. `@Suppress(key, reason)` on the controller or the handler, or `suppress` of
 * `WarningSettings`, silences the warning and keeps the method open.
 */
interface UnsecuredMethods {
  /**
   * Checks a method and warns when it has no security.
   * @returns The developer error to close it with; `undefined` when it runs (it has security, is
   * `@Public`, is Leyyo's own, the warning is silenced, or `shouldClose` is off).
   */
  check(method: CheckedMethod): DeveloperError | undefined;
  /**
   * Whether a method without security is closed: in production and staging
   * (`deployment.environment` of leyyo/core, `production` until `DEPLOY_ENV` or `NODE_ENV` states
   * it) unless `GRPC_SERVER_SHOULD_CLOSE_UNSECURED_HANDLERS=false`; in a stated development or
   * test environment and before the config is loaded, it is a warning only.
   */
  readonly shouldClose: boolean;
}

class UnsecuredMethodsImpl implements UnsecuredMethods {
  check(method: CheckedMethod): DeveloperError | undefined {
    const { cls, member, path } = method;
    if (method.plan.middleware.some((m) => m.def.tags.includes('security'))) {
      return undefined;
    }
    const opens = registry.decoratorsOf(cls, { tags: ['opens-security'] });
    if (opens.some((e) => e.member === undefined || e.member === member)) {
      return undefined;
    }
    if (classOrigin.isOfLeyyo(cls)) {
      return undefined;
    }
    const where = `${cls.name}.${member}`;
    const key = 'leyyo.grpc.method.unsecured';
    const message = `The gRPC method ${path} of ${where} has neither security nor @Public`;
    const params = {
      path,
      target: where,
      hint: 'Every gRPC method says who may call it: a security middleware (@Authenticate, a permission rule, an app-wide one of the grpc context) or @Public for a method open to everyone. In production and staging, and while DEPLOY_ENV (or NODE_ENV) states no environment, a method that says nothing is closed (it answers INTERNAL with a developer error) unless GRPC_SERVER_SHOULD_CLOSE_UNSECURED_HANDLERS=false.',
      fix: `Put a security decorator of @leyyo/security on ${where} or its controller (or add one for the app), or @Public() when the method is open on purpose.`,
    };
    const target = { cls, member };
    // eslint-disable-next-line leyyo/developer-warning-key -- the literal above, also used to read its suppression
    developerWarnings.warn(key, message, params, target);
    if (
      suppressions.reasonOf(key, target) !== undefined ||
      (settings.isLoaded && Object.hasOwn(settings.get(WarningSettings).suppress, key))
    ) {
      return undefined;
    }
    const error = new DeveloperError('leyyo.grpc.unsecured-method', message, params);
    developerTodos.write(error);
    return this.shouldClose ? error : undefined;
  }

  get shouldClose(): boolean {
    return (
      config.isLoaded &&
      CLOSING_ENVIRONMENTS.includes(deployment.environment) &&
      config.get(GrpcServerConfig).shouldCloseUnsecuredHandlers
    );
  }
}

/** The check of gRPC methods without security, as the controllers are mounted. */
export const unsecuredMethods: UnsecuredMethods = new UnsecuredMethodsImpl();
