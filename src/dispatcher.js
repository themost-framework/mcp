import { IncomingMessage, ServerResponse } from 'http';
import { TraceUtils } from '@themost/common';
import { McpToolError } from './errors';

/**
 * The headers of the original request which are available to service requests
 */
const InheritedHeaders = [
    'authorization', 'cookie', 'host', 'user-agent', 'accept-language',
    'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto'
];

/**
 * Creates a request which is going to be handled in-process. It shares the data context and the user of
 * its parent, by following the same convention with the $batch middleware of @themost/express (parentReq)
 */
function createRequest(parentReq, { method, url, query, body }) {
    const req = new IncomingMessage(parentReq.socket);
    const headers = {};
    InheritedHeaders.forEach((name) => {
        if (parentReq.headers[name] != null) {
            headers[name] = parentReq.headers[name];
        }
    });
    headers.accept = 'application/json';
    if (body !== undefined) {
        const content = Buffer.from(JSON.stringify(body));
        headers['content-type'] = 'application/json';
        headers['content-length'] = content.length.toString();
        // the body parser of express 5 reads the content again, although the body is already parsed
        req.push(content);
    }
    req.push(null);
    Object.assign(req, { method, url, headers, complete: true });
    // use express prototypes because the service router may be used directly
    Object.setPrototypeOf(req, parentReq.app.request);
    const define = (name, descriptor) => Object.defineProperty(req, name, Object.assign({
        configurable: true,
        enumerable: true
    }, descriptor));
    define('query', { value: query, writable: true });
    define('body', { value: body, writable: true });
    // disable the body parser of express 4
    define('_body', { value: true, writable: true });
    define('parentReq', { value: parentReq });
    define('context', { get: () => parentReq.context });
    define('user', {
        get: () => parentReq.user,
        set: (value) => {
            parentReq.user = value;
        }
    });
    return req;
}

/**
 * Creates a response which collects data instead of sending them
 */
function createResponse(req, parentReq, maxResponseSize, callback) {
    const res = new ServerResponse(req);
    Object.setPrototypeOf(res, parentReq.app.response);
    req.res = res;
    let chunks = [];
    let size = 0;
    let completed = false;
    const complete = (err, body) => {
        if (completed) {
            return;
        }
        completed = true;
        chunks = [];
        callback(err, { status: res.statusCode, contentType: String(res.getHeader('Content-Type') || ''), body });
        res.emit('finish');
    };
    const append = (chunk, encoding) => {
        if (completed || chunk == null) {
            return;
        }
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === 'string' ? encoding : undefined);
        size += buffer.length;
        if (size > maxResponseSize) {
            return complete(new McpToolError(`The result exceeds the maximum size of ${maxResponseSize} bytes. Use $select, $filter or a smaller $top.`, 413));
        }
        chunks.push(buffer);
    };
    Object.assign(res, {
        json(data) {
            if (!res.getHeader('Content-Type')) {
                res.setHeader('Content-Type', 'application/json');
            }
            return res.end(JSON.stringify(data));
        },
        send(data) {
            if (data != null && typeof data === 'object' && Buffer.isBuffer(data) === false) {
                return res.json(data);
            }
            return res.end(data == null ? undefined : (Buffer.isBuffer(data) ? data : String(data)));
        },
        write(chunk, encoding, cb) {
            append(chunk, encoding);
            const done = typeof encoding === 'function' ? encoding : cb;
            if (typeof done === 'function') {
                process.nextTick(done);
            }
            return true;
        },
        end(chunk, encoding, cb) {
            if (typeof chunk !== 'function') {
                append(chunk, encoding);
            }
            complete(null, Buffer.concat(chunks));
            const done = [chunk, encoding, cb].find((item) => typeof item === 'function');
            if (done) {
                process.nextTick(done);
            }
            return res;
        }
    });
    return { res, fail: (err) => complete(err) };
}

/**
 * Converts any error to an error that may be returned to an agent
 */
function toToolError(err) {
    if (err instanceof McpToolError) {
        return err;
    }
    const status = err.statusCode || err.status;
    if (status >= 400 && status < 500) {
        return new McpToolError(err.message, status);
    }
    if (/^E_?[A-Z]+$/.test(err.code) && typeof err.model === 'string' && err.innerMessage == null) {
        // this is a validation error of the data layer e.g. a required value is missing
        return new McpToolError(`${err.message} [${err.model}${err.field ? `.${err.field}` : ''}]`, 409);
    }
    // an unexpected error may contain sensitive information e.g. a database error
    TraceUtils.error(err);
    return new McpToolError('The request failed because of an internal error.', 500);
}

/**
 * Executes OData requests in-process by using the service router of the application.
 */
class ServiceDispatcher {
    /**
     * @param {{router: *, servicePath: string=, maxResponseSize: number}} options
     */
    constructor(options) {
        this.router = options.router;
        this.servicePath = (options.servicePath || '').replace(/\/$/, '');
        this.maxResponseSize = options.maxResponseSize;
        // the last request of each http request
        this.pending = new WeakMap();
    }

    /**
     * @param {import('express').Request} parentReq
     * @param {{method: string=, path: Array<string>, query: *=, body: *=}} request
     * @returns {Promise<{status: number, contentType: string, body: *}>}
     */
    execute(parentReq, request) {
        // requests share the same data context, so execute them sequentially
        const last = this.pending.get(parentReq) || Promise.resolve();
        const current = last.then(() => this.executeRequest(parentReq, request));
        this.pending.set(parentReq, current.catch(() => {}));
        return current;
    }

    async executeRequest(parentReq, { method = 'GET', path, query, body }) {
        const params = {};
        Object.entries(query || {}).forEach(([name, value]) => {
            if (value != null) {
                params[name] = typeof value === 'object' ? JSON.stringify(value) : String(value);
            }
        });
        const search = new URLSearchParams(params).toString();
        const url = this.servicePath + '/' + path.map((segment) => encodeURIComponent(segment)).join('/') + (search ? `?${search}` : '');
        const response = await new Promise((resolve, reject) => {
            const req = createRequest(parentReq, { method, url, query: params, body });
            const { res, fail } = createResponse(req, parentReq, this.maxResponseSize, (err, result) => {
                return err ? reject(err) : resolve(result);
            });
            this.router.handle(req, res, (err) => {
                fail(err || new McpToolError('The specified resource cannot be found or is inaccessible.', 404));
            });
        }).catch((err) => {
            throw toToolError(err);
        });
        const isJson = /json/i.test(response.contentType);
        if (isJson) {
            const text = response.body.toString('utf8');
            response.body = text.length ? JSON.parse(text) : null;
        }
        if (response.status >= 400) {
            throw toToolError(Object.assign(new Error((isJson && response.body && response.body.message) || `The request failed with status ${response.status}.`), {
                statusCode: response.status
            }));
        }
        return response;
    }
}

export { ServiceDispatcher, toToolError };
