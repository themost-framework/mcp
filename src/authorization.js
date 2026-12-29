const MetadataPath = '/.well-known/oauth-protected-resource';

// the errors of @themost/common for a token which is missing, invalid or expired
const UnauthorizedStatus = [401, 498, 499];

function getPath(path) {
    return '/' + path.replace(/^\/|\/$/g, '');
}

/**
 * Handles the resource server part of MCP authorization. Validating tokens is a task of the application.
 */
class ResourceServer {
    /**
     * @param {{path: string, resource: string=, authorizationServers: Array<string>=, scopes: Array<string>=, resourceName: string=}} options
     */
    constructor(options) {
        this.options = options;
        this.path = getPath(options.path);
    }

    /**
     * Returns the canonical uri of this server
     */
    getResource(req) {
        if (this.options.resource) {
            return this.options.resource.replace(/\/$/, '');
        }
        return `${req.protocol}://${req.get('host')}${req.baseUrl}${this.path}`;
    }

    getMetadataUrl(req) {
        const { origin, pathname } = new URL(this.getResource(req));
        return `${origin}${MetadataPath}${pathname.replace(/\/$/, '')}`;
    }

    hasMetadata() {
        const { authorizationServers } = this.options;
        return Array.isArray(authorizationServers) && authorizationServers.length > 0;
    }

    /**
     * Sends protected resource metadata (RFC 9728), if the given request asks for them
     * @returns {boolean}
     */
    trySendMetadata(req, res) {
        if (this.hasMetadata() === false || req.path.startsWith(MetadataPath) === false) {
            return false;
        }
        const paths = [new URL(this.getMetadataUrl(req)).pathname, `${MetadataPath}${this.path}`];
        if (paths.includes(req.path.replace(/\/$/, '')) === false || ['GET', 'HEAD', 'OPTIONS'].includes(req.method) === false) {
            return false;
        }
        const { authorizationServers, scopes, resourceName } = this.options;
        res.set('Access-Control-Allow-Origin', '*');
        res.set('Access-Control-Allow-Headers', '*');
        if (req.method === 'OPTIONS') {
            res.status(204).end();
            return true;
        }
        res.json({
            resource: this.getResource(req),
            authorization_servers: authorizationServers,
            scopes_supported: scopes,
            bearer_methods_supported: ['header'],
            resource_name: resourceName
        });
        return true;
    }

    getChallenge(req, error) {
        const params = [];
        if (error) {
            params.push(`error="${error}"`);
        }
        if (this.hasMetadata()) {
            params.push(`resource_metadata="${this.getMetadataUrl(req)}"`);
        }
        if (Array.isArray(this.options.scopes) && this.options.scopes.length > 0) {
            params.push(`scope="${this.options.scopes.join(' ')}"`);
        }
        return params.length ? `Bearer ${params.join(', ')}` : 'Bearer';
    }

    /**
     * Adds the challenge of this server to any response with status 401, including those
     * sent by the authentication middleware of the application e.g. passport
     */
    addChallenge(req, res) {
        const { writeHead } = res;
        const self = this;
        res.writeHead = function(status, ...args) {
            if (status === 401) {
                const error = req.headers.authorization ? 'invalid_token' : null;
                this.setHeader('WWW-Authenticate', self.getChallenge(req, error));
            }
            return writeHead.call(this, status, ...args);
        };
    }

    /**
     * Returns true if the given error, or the error that caused it, is about an invalid token
     */
    isUnauthorized(err) {
        return UnauthorizedStatus.includes(err.statusCode || err.status) || ['TokenExpiredError', 'JsonWebTokenError', 'NotBeforeError'].includes(err.name);
    }
}

export { ResourceServer, getPath };
