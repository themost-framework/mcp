# @themost/mcp

Remote [MCP](https://modelcontextprotocol.io) server middleware for applications based on `@themost/express` and `@themost/data`.

Add it to an application and AI agents can discover, query and (if you allow it) modify the application's data on behalf of the signed-in user. Tools are derived from the OData model of the application, so there is nothing to write for each model.

## Installation

    npm i @themost/mcp

It requires Node.js 20 or later and supports both release lines of `@themost/express`: 1.9.x (Express 4) and 5.x (Express 5).

## Usage

```js
const { mcpRouter } = require('@themost/mcp');

app.use(express.json({ reviver: dateReviver }));
app.use(dataApplication.middleware(app));

app.use(mcpRouter(dataApplication, {
    // the authentication middleware that you already use for your api
    authenticate: passport.authenticate('bearer', { session: false }),
    resource: 'https://api.example.com/mcp',
    authorizationServers: ['https://auth.example.com'],
    scopes: ['profile']
}));

app.use('/api', passport.authenticate('bearer', { session: false }), serviceRouter);
```

Add `mcpRouter()` to the root of the application. It serves `/mcp` and `/.well-known/oauth-protected-resource/mcp`, and passes any other request.

### Example

`examples/test-server.js` adds an MCP server to [@themost/test](https://github.com/themost-framework/themost-test), prints an access token and serves `http://localhost:3000/mcp`:

    npm install
    npm run build
    npm run example

Then, for example, with Claude Code:

    claude mcp add --transport http themost-test http://localhost:3000/mcp --header "Authorization: Bearer <access token>"

## Tools

| Tool | Operation | OData request |
|---|---|---|
| `list_entity_sets` | | service document |
| `describe_entity_set` | | `$metadata`, with the titles and descriptions of the model |
| `query_entity_set` | `read` | `GET /Orders?$filter=...`, `GET /People/5/orders` |
| `get_entity` | `read` | `GET /Orders/5` |
| `call_function` | `function` | `GET /Users/Me`, `GET /Orders/5/func` |
| `create_entity` | `create` | `POST /Orders` |
| `update_entity` | `update` | `POST /Orders/5` |
| `delete_entity` | `delete` | `DELETE /Orders/5` |
| `invoke_action` | `action` | `POST /Users/action`, `POST /Orders/5/action` |

There is a small number of generic tools, instead of a set of tools for each model, because an application may have hundreds of models and agents read the definition of every tool.

**Agents have read-only access by default.** Use `entitySets` to change it:

```js
entitySets: {
    '*': ['read', 'function'],                  // any other entity set. This is the default
    'Orders': true,                             // all operations
    'Products': ['read', 'create', 'update'],
    'Users': false                              // not available to agents
}
```

Options may be set in application configuration also (`settings/mcp`):

```json
{ "settings": { "mcp": { "entitySets": { "*": ["read"], "Orders": true } } } }
```

| Option | Default | |
|---|---|---|
| `path` | `/mcp` | The path of the MCP endpoint |
| `authenticate` | | The authentication middleware |
| `allowAnonymous` | `false` | Accept requests without a user |
| `entitySets` | `{ "*": ["read", "function"] }` | The operations available to agents |
| `resource` | from request | The public URL of the MCP endpoint |
| `authorizationServers`, `scopes` | | Published to clients, see Authorization |
| `allowedOrigins` | `localhost` | The host names of browser-based clients |
| `maxTop` | `100` | The maximum `$top` |
| `maxResponseSize` | `262144` | The maximum size of a result in bytes |
| `router`, `servicePath` | service router | See Security |
| `name`, `version`, `instructions` | | Server information and instructions for agents |

## Extending the server

Use `McpService` to add tools. A handler receives the data context of the current user. Input schemas may be JSON schemas or [Standard Schema](https://standardschema.dev) objects, e.g. zod.

```js
const { McpService, McpToolError } = require('@themost/mcp');

dataApplication.getService(McpService).addTool({
    name: 'top_products',
    description: 'Returns the most expensive products of a category',
    inputSchema: {
        type: 'object',
        properties: { category: { type: 'string' } },
        required: ['category']
    },
    annotations: { readOnlyHint: true },
    handler({ category }, { context, execute }) {
        return context.model('Product').where('category').equal(category)
            .orderByDescending('price').take(5).getItems();
        // or execute an OData request: execute({ path: ['Products'], query: { $top: 5 } })
    }
});
```

- `removeTool(name)` removes a tool, and `addTool()` replaces a tool that has the same name.
- `extend((server, { context }) => { ... })` gives access to the underlying `McpServer`, for adding resources and prompts.
- `dataApplication.useStrategy(McpService, MyMcpService)` uses a subclass. Call it before `mcpRouter()`.

Throw `McpToolError` to return a message to the agent. The message of any other unexpected error is logged and is not returned.

## Security

**How requests are executed.** A tool does not access the database directly. It sends an in-process request to the service router, using the data context and the user of the MCP request. Privileges, scopes, validation, listeners and extensions of the service router are applied exactly as in the API.

**Middleware of your API.** By default, requests go directly to the service router. If your application protects `/api` with additional middleware, for example `app.use('/api', authenticate, onlyActiveUsers, serviceRouter)`, that middleware **does not run** for agents. Set the following options to pass requests through the whole application:

```js
mcpRouter(dataApplication, { router: app, servicePath: '/api', authenticate })
```

**Hidden data.** Models marked as `hidden` and entity sets excluded by `entitySets` cannot be listed, queried, expanded, or used in `$filter`, `$select`, `$orderby` or `$groupby`. There are two limits:

- An excluded entity set may still be reachable through the entity set of its base type, which has the properties of the base type only.
- The result of a function or a custom tool that returns `Object` is not filtered.

`entitySets` reduces what agents can use. It is not a replacement for the privileges of a model.

**Modifications.** `POST /Orders` updates an existing object if a unique constraint matches. `create_entity` refuses to do this, so an agent which is allowed only to create objects cannot update them. `$state` is not accepted from agents.

**Content.** Data may contain text written by other people. Agents are instructed to treat it as data, but this is not a guarantee, so be careful when you allow modifications.

## Authorization

An MCP server is an OAuth 2.0 resource server. This module publishes protected resource metadata (RFC 9728) and answers an unauthorized request with status `401` and a `WWW-Authenticate` challenge, including requests rejected by passport or by the 498 and 499 errors of `@themost/common`. The rest belongs to your application:

- **Your authentication middleware validates the token, including its audience.** The MCP specification requires accepting only tokens issued for this server (`resource`). This module cannot validate it for you.
- **Interactive clients need an authorization server** that supports OAuth 2.1 with PKCE, publishes its metadata, and accepts the client through client ID metadata documents, pre-registration or dynamic registration. The authorization server of `@themost/test` does not, so use a token header with the example.
- `context.user.authenticationScope` is used by the data layer for privileges that define a `scope`, as usual.

## Protocol

The server is stateless, so it can be used behind a load balancer. It supports MCP 2026-07-28 and clients of the previous versions of Streamable HTTP (2025).

Agents write standard OData, so two expressions are converted before a query is executed: `contains(name,'a')` to `contains(name,'a') eq true`, and `date ge 2024-01-01` to `date ge '2024-01-01'`. The data layer reads the latter as a subtraction and returns wrong results.

## Development

    npm test                 # @themost/test, express 4
    npm run test:express5    # the built package, express 5
    npm run lint

## License

BSD-3-Clause
