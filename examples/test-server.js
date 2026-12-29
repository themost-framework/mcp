/**
 * Serves @themost/test, a sample API server for @themost/data, together with a remote MCP server
 *
 *      npm run build && npm run example
 *
 * MCP endpoint: http://localhost:3000/mcp
 */
const express = require('express');
const passport = require('passport');
const { getApplication, serveApplication, getServerAddress, getToken } = require('@themost/test');
const { mcpRouter, McpService } = require('../dist/index.cjs.js');

async function main() {
    const testApplication = getApplication();
    const dataApplication = testApplication.get('ExpressDataApplication');

    const app = express();
    app.use(mcpRouter(dataApplication, {
        entitySets: {
            '*': ['read', 'function'],
            Orders: true,
            Products: ['read', 'create', 'update']
        },
        // use the bearer strategy of the api server
        authenticate: passport.authenticate('bearer', { session: false })
    }));
    app.use(testApplication);

    // add a tool which uses the data context of the current user
    dataApplication.getService(McpService).addTool({
        name: 'top_products',
        description: 'Returns the most expensive products of a category',
        inputSchema: {
            type: 'object',
            properties: { category: { type: 'string' } },
            required: ['category']
        },
        annotations: { readOnlyHint: true },
        handler({ category }, { context }) {
            return context.model('Product').where('category').equal(category)
                .select('id', 'name', 'price').orderByDescending('price').take(5).getItems();
        }
    });

    const server = await serveApplication(app, process.env.PORT || 3000);
    const address = getServerAddress(server);
    const { access_token } = await getToken(address, 'alexis.rees@example.com', 'secret');
    console.log(`MCP endpoint: ${address}mcp`);
    console.log(`Authorization: Bearer ${access_token}`);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
