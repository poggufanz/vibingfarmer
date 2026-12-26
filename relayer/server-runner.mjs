// Import-safe standalone entry point.  Tests and local tooling can import this module without
// reading secrets, opening a socket, or changing process state.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './src/config.mjs';
import { createRelayerServer, DEFAULT_SHUTDOWN_TIMEOUT_MS } from './src/server.mjs';
import { runtimePreflight } from './src/runtimePreflight.mjs';
import { createSafeLogger } from './src/safeLogger.mjs';

export async function runRelayer({
  env = process.env,
  port = Number(env.RELAYER_PORT || 8788),
  loadConfigFn = loadConfig,
  createServerFn = createRelayerServer,
  preflightFn = runtimePreflight,
  logger = createSafeLogger({ mode: env.NODE_ENV || 'development' }),
  processLike = process,
  shutdownTimeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
} = {}) {
  let server = null;
  let serverClosed = false;
  let signalShutdown = null;
  const signalHandlers = [];
  const cleanupSignalHandlers = () => {
    for (const [signal, handler] of signalHandlers) {
      try { processLike.removeListener?.(signal, handler); } catch {}
    }
  };
  const closeServer = () => {
    if (!server || serverClosed) return;
    serverClosed = true;
    try { server.close?.(); } catch {}
  };
  try {
    const config = loadConfigFn(env);
    // The production composition owns the durable stores and reporter client. Construct that
    // resource graph without workers/listener, then hand its real probes to the fail-closed gate.
    // Injected test/tool factories retain the simpler preflight-before-construction ordering.
    const composedDefault = createServerFn === createRelayerServer && preflightFn === runtimePreflight;
    if (composedDefault) {
      await preflightFn({ config, env, logger, staticOnly: true });
      server = createServerFn(config);
      try {
        await preflightFn({
          config,
          env,
          logger,
          dependencies: server.preflightDependencies,
        });
      } catch (error) {
        closeServer();
        throw error;
      }
    } else {
      await preflightFn({ config, env, logger });
      server = createServerFn(config);
    }
    const requestShutdown = () => {
      if (signalShutdown) return signalShutdown;
      signalShutdown = (async () => {
        let exitCode = 0;
        try {
          if (typeof server?.shutdown === 'function') {
            await server.shutdown({ timeoutMs: shutdownTimeoutMs });
          } else {
            closeServer();
          }
        } catch (error) {
          exitCode = 1;
          try { logger.error('RELAYER_SHUTDOWN_FAILED', {}); } catch {}
        } finally {
          cleanupSignalHandlers();
        }
        try {
          if (typeof processLike.exit === 'function') processLike.exit(exitCode);
          else processLike.exitCode = exitCode;
        } catch {}
        return exitCode;
      })();
      return signalShutdown;
    };
    // Install signal handlers before listener startup can have launched recovery work. A signal
    // arriving while startup is still pending still drives the same production shutdown path.
    if (typeof processLike.on === 'function') {
      for (const signal of ['SIGTERM', 'SIGINT']) {
        const handler = () => { void requestShutdown(); };
        signalHandlers.push([signal, handler]);
        processLike.on(signal, handler);
      }
    }
    const listener = await server.listen(port);
    if (signalShutdown) {
      await signalShutdown;
      return { ok: false, code: 'RELAYER_SHUTDOWN_REQUESTED' };
    }
    try { logger.info('RELAYER_LISTENING', { port }); } catch {}
    return { ok: true, config, server, listener, shutdown: requestShutdown };
  } catch (error) {
    cleanupSignalHandlers();
    if (signalShutdown) {
      try { await signalShutdown; } catch {}
      return { ok: false, code: 'RELAYER_SHUTDOWN_REQUESTED' };
    }
    closeServer();
    const code = error?.code === 'RUNTIME_PREFLIGHT_FAILED'
      ? error.reasonCode || 'RUNTIME_PREFLIGHT_FAILED'
      : 'RELAYER_STARTUP_FAILED';
    try { logger.error(code, {}); } catch {}
    processLike.exitCode = 1;
    return { ok: false, code };
  }
}

const invokedDirectly = process.argv[1]
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  void runRelayer();
}
