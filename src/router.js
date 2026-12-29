import { AsyncLocalStorage } from 'async_hooks';
import { TraceUtils } from '@themost/common';
import { createMcpHandler, validateOriginHeader, localhostAllowedOrigins } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { McpService } from './service';
import { ResourceServer } from './authorization';

function sendError(res, status, message) {
    return res.status(status).json({ jsonrpc: '2.0', error: { code: -32000, message }, id: null });
}

/**
 * Restores the strings that have been converted to dates by express.json({ reviver: dateReviver }), because
 * the version of the protocol is a date e.g. 2026-07-28. A date without time is always parsed as UTC midnight.
 */
function restoreDates(value) {
    if (value instanceof Date) {
        return value.toISOString().replace(/T00:00:00\.000Z$/, '');
    }
    if (Array.isArray(value)) {
        return value.map(restoreDates);
    }
    if (value != null && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, restoreDates(item)]));
    }
    return value;
}

/**
 * Creates a data context, if the given request does not have any,
 * because the router has been added before the middleware of the data application
 */
function ensureContext(app, req, res) {
    if (req.context) {
        return;
    }
    const context = app.createContext();
    Object.defineProperty(context, 'user', {
        configurable: true,
        get: () => req.user,
        set: (value) => {
            req.user = value;
            if (typeof context.refreshState === 'function') {
                context.refreshState();
            }
        }
    });
    Object.defineProperty(req, 'context', { configurable: true, get: () => context });
    res.once('close', () => {
        context.finalize((err) => {
            if (err) {
                TraceUtils.warn('An error occurred while finalizing the data context of an MCP request');
                TraceUtils.warn(err);
            }
        });
    });
}

/**
 * Returns a middleware which serves a remote MCP server for the given data application.
 * Add it to the root of an express application because it serves /.well-known/oauth-protected-resource also.
 * @param {import('@themost/express').ExpressDataApplication} app
 * @param {import('./index').McpOptions=} options
 * @returns {import('express').RequestHandler}
 */
function mcpRouter(app, options) {
    if (app.hasService(McpService) === false) {
        app.useService(McpService);
    }
    const service = app.getService(McpService);
    service.configure(options);
    const { authenticate, allowAnonymous, allowedOrigins, path, resource, authorizationServers, scopes, name } = service.options;
    const resourceServer = new ResourceServer({ path, resource, authorizationServers, scopes, resourceName: name });
    const origins = (allowedOrigins || []).concat(localhostAllowedOrigins());

    const currentRequest = new AsyncLocalStorage();
    const onerror = (err) => TraceUtils.error(err);
    const handler = toNodeHandler(createMcpHandler(() => service.createServer(currentRequest.getStore()), { onerror }), { onerror });

    return function mcpMiddleware(req, res, next) {
        if (resourceServer.trySendMetadata(req, res)) {
            return;
        }
        if (req.path.replace(/\/$/, '') !== resourceServer.path.replace(/\/$/, '')) {
            return next();
        }
        // validate origin in order to prevent dns rebinding
        if (validateOriginHeader(req.headers.origin, origins).ok === false) {
            return sendError(res, 403, 'Invalid Origin header');
        }
        res.set('Cache-Control', 'no-store');
        ensureContext(app, req, res);
        resourceServer.addChallenge(req, res);
        const serve = (err) => {
            if (err) {
                if (resourceServer.isUnauthorized(err)) {
                    return sendError(res, 401, 'Unauthorized');
                }
                return next(err);
            }
            const user = req.context.user;
            if (allowAnonymous !== true && (user == null || user.name == null || user.name === 'anonymous')) {
                return sendError(res, 401, 'Unauthorized');
            }
            return currentRequest.run(req, () => handler(req, res, restoreDates(req.body))).catch(next);
        };
        if (typeof authenticate === 'function') {
            return authenticate(req, res, serve);
        }
        return serve();
    };
}

export { mcpRouter };
