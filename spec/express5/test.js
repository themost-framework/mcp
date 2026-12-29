/* Uses the models and the database of @themost/test with express 5, because @themost/test itself uses express 4 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { ExpressDataApplication, serviceRouter, dateReviver } = require('@themost/express');
const { Client, StreamableHTTPClientTransport } = require('@modelcontextprotocol/client');
const { mcpRouter, McpService } = require('@themost/mcp');

const source = path.dirname(require.resolve('@themost/test', { paths: [path.resolve(__dirname, '../..')] }));

async function main() {
    assert.match(require('express/package.json').version, /^5\./);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-express5-'));
    process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
    fs.cpSync(path.join(source, 'config/models'), path.join(root, 'config/models'), { recursive: true });
    const database = path.join(root, 'local.db');
    fs.copyFileSync(path.join(source, 'db/local.db'), database);
    // use plain data objects
    fs.readdirSync(path.join(root, 'config/models')).forEach((file) => {
        const filePath = path.join(root, 'config/models', file);
        const model = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        delete model.classPath;
        delete model.eventListeners;
        fs.writeFileSync(filePath, JSON.stringify(model));
    });
    const settings = JSON.parse(fs.readFileSync(path.join(source, 'config/app.json'), 'utf8'));
    settings.adapters = [{ name: 'test', invariantName: 'sqlite', default: true, options: { database } }];
    settings.settings.mcp = { entitySets: { '*': ['read'], Products: true } };
    fs.writeFileSync(path.join(root, 'config/app.json'), JSON.stringify(settings));

    const dataApplication = new ExpressDataApplication(path.join(root, 'config'));
    const authenticate = (req, res, next) => {
        req.user = { name: req.get('authorization').replace('Bearer ', ''), authenticationType: 'Bearer' };
        next();
    };
    const app = express();
    app.use(express.json({ reviver: dateReviver }));
    app.use(dataApplication.middleware(app));
    app.use(mcpRouter(dataApplication, { authenticate }));
    app.use('/api', authenticate, serviceRouter);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const url = new URL(`http://127.0.0.1:${server.address().port}/mcp`);

    async function test(options) {
        dataApplication.getService(McpService).configure(options);
        const client = new Client({ name: 'test', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
        await client.connect(new StreamableHTTPClientTransport(url, {
            requestInit: { headers: { Authorization: 'Bearer alexis.rees@example.com' } }
        }));
        const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
        const query = { entitySet: 'Orders', $top: 3, $count: true, $select: 'id,customer', $expand: 'customer($select=id,description)' };
        const orders = await call('query_entity_set', query);
        assert.equal(orders.value.length, 3);
        assert.ok(orders['@odata.count'] > 3);
        assert.ok(orders.value[0].customer.description);
        const { id, ...product } = await call('create_entity', { entitySet: 'Products', data: { name: 'Test', model: 'EXPRESS5', releaseDate: '2024-05-01' } });
        assert.equal(product.model, 'EXPRESS5');
        await call('update_entity', { entitySet: 'Products', key: id, data: { price: 5 } });
        assert.equal((await call('get_entity', { entitySet: 'Products', key: id })).price, 5);
        await call('delete_entity', { entitySet: 'Products', key: id });
        assert.equal((await call('get_entity', { entitySet: 'Products', key: id })).status, 404);
        await client.close();
    }
    await test({ router: undefined });
    // service requests pass through the whole application
    await test({ router: app, servicePath: '/api' });
    console.log('express 5: passed');
    process.exit(0);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
