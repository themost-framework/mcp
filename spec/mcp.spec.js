import express from 'express';
import passport from 'passport';
import request from 'supertest';
import { z } from 'zod';
import { EdmMapping } from '@themost/data';
import { dateReviver } from '@themost/express';
import { getApplication, finalizeApplication, serveApplication, getServerAddress, getToken } from '@themost/test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { mcpRouter, McpService, McpToolError } from '@themost/mcp';

const ADMIN = 'alexis.rees@example.com';

describe('@themost/mcp', () => {
    let testApplication;
    let dataApplication;
    let app;
    let server;
    let address;
    let adminToken;
    let userToken;
    let customer;
    // replaced by each test
    let middleware;
    const clients = [];

    function use(options) {
        middleware = mcpRouter(dataApplication, Object.assign({
            entitySets: undefined,
            router: undefined,
            servicePath: undefined,
            authorizationServers: undefined,
            allowAnonymous: false,
            maxTop: 100,
            maxResponseSize: 262144,
            authenticate: passport.authenticate('bearer', { session: false })
        }, options));
    }

    async function connect(token, options) {
        const client = new Client({ name: 'test', version: '1.0.0' }, options);
        await client.connect(new StreamableHTTPClientTransport(new URL('mcp', address), {
            requestInit: { headers: { Authorization: `Bearer ${token}` } }
        }));
        clients.push(client);
        return client;
    }

    async function call(client, name, args) {
        const result = await client.callTool({ name, arguments: args });
        const [content] = result.content;
        let value = content.text;
        try {
            value = JSON.parse(content.text);
        } catch {
            // this is not json
        }
        return { isError: result.isError === true, value, content };
    }

    async function api(path, token) {
        const response = await fetch(new URL(`api/${path}`, address), {
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
        });
        return response.json();
    }

    beforeAll(async () => {
        testApplication = getApplication();
        dataApplication = testApplication.get('ExpressDataApplication');
        // create the service now, in order to use the sample application with extra members
        const User = dataApplication.createContext().model('User').getDataObjectType();
        const descriptor = { value: async function(context, message) { return { message, user: context.user.name }; } };
        EdmMapping.action('Echo', 'Object')(User, 'echo', descriptor);
        EdmMapping.param('message', 'Edm.String', false)(User, 'echo', descriptor);
        Object.defineProperty(User, 'echo', Object.assign({ configurable: true, enumerable: true, writable: true }, descriptor));
        const builder = dataApplication.getBuilder();
        builder.clean(true);
        builder.initializeSync();

        app = express();
        // the body parser of applications which are based on @themost/express converts strings to dates
        app.use('/mcp', express.json({ reviver: dateReviver }));
        app.use((req, res, next) => middleware(req, res, next));
        app.use(testApplication);
        use();
        server = await serveApplication(app, 0);
        address = getServerAddress(server);
        adminToken = (await getToken(address, ADMIN, 'secret')).access_token;
        // find a customer with orders who is not an administrator
        const { value: [order] } = await api('Orders?$top=1&$filter=customer/user ne null&$select=id,customer/id as customer,customer/user/name as user', adminToken);
        customer = order;
        userToken = (await getToken(address, order.user, 'secret')).access_token;
    });

    beforeEach(() => use());

    afterEach(async () => {
        await Promise.all(clients.splice(0).map((client) => client.close()));
    });

    afterAll(async () => {
        if (server) {
            server.closeAllConnections();
            await new Promise((resolve) => server.close(resolve));
        }
        await finalizeApplication(testApplication);
    });

    describe('protocol', () => {
        it.each([
            ['2025-11-25', undefined],
            ['2026-07-28', { versionNegotiation: { mode: { pin: '2026-07-28' } } }]
        ])('should serve protocol version %s', async (version, options) => {
            const client = await connect(adminToken, options);
            expect(client.getNegotiatedProtocolVersion()).toBe(version);
            const { tools } = await client.listTools();
            expect(tools.map(({ name }) => name)).toEqual([
                'list_entity_sets', 'describe_entity_set', 'query_entity_set', 'get_entity', 'call_function'
            ]);
            const { value } = await call(client, 'query_entity_set', { entitySet: 'Products', $top: 1 });
            expect(value.value.length).toBe(1);
        });

        it('should validate origin', async () => {
            await request(app).post('/mcp').set('Origin', 'https://evil.example.com').send({}).expect(403);
        });

        it('should pass other requests', async () => {
            await request(app).get('/api/Products').set('Authorization', `Bearer ${adminToken}`).expect(200);
        });
    });

    describe('authorization', () => {
        const message = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
        const post = () => request(app).post('/mcp').set('Accept', 'application/json, text/event-stream').send(message);

        it('should reject a request without a valid token', async () => {
            use({ authorizationServers: ['https://auth.example.com'], resource: 'https://api.example.com/mcp', scopes: ['profile'] });
            let response = await post().expect(401);
            const metadata = 'resource_metadata="https://api.example.com/.well-known/oauth-protected-resource/mcp", scope="profile"';
            expect(response.get('WWW-Authenticate')).toBe(`Bearer ${metadata}`);
            // @themost/common uses status 498 for an invalid token
            response = await post().set('Authorization', 'Bearer invalid').expect(401);
            expect(response.get('WWW-Authenticate')).toBe(`Bearer error="invalid_token", ${metadata}`);
        });

        it('should reject a request when there is no authentication middleware', async () => {
            use({ authenticate: undefined });
            await post().expect(401);
        });

        it('should serve protected resource metadata', async () => {
            await request(app).get('/.well-known/oauth-protected-resource/mcp').expect(404);
            use({ authorizationServers: ['https://auth.example.com'], resource: 'https://api.example.com/mcp', scopes: ['profile'] });
            const { body } = await request(app).get('/.well-known/oauth-protected-resource/mcp').expect(200);
            expect(body).toMatchObject({
                resource: 'https://api.example.com/mcp',
                authorization_servers: ['https://auth.example.com'],
                scopes_supported: ['profile']
            });
        });
    });

    describe('privileges', () => {
        it('should return only data of the current user', async () => {
            const args = { entitySet: 'Orders', $count: true, $select: 'id,customer', $top: 100 };
            const admin = await call(await connect(adminToken), 'query_entity_set', args);
            const user = await call(await connect(userToken), 'query_entity_set', args);
            expect(user.value['@odata.count']).toBeGreaterThan(0);
            expect(user.value['@odata.count']).toBeLessThan(admin.value['@odata.count']);
            expect(user.value.value.every((order) => order.customer === customer.customer)).toBe(true);
            // the same as the api
            const { value } = await api('Orders?$top=100&$select=id', userToken);
            expect(user.value.value.map(({ id }) => id).sort()).toEqual(value.map(({ id }) => id).sort());
        });

        it('should not allow a user to modify data without privileges', async () => {
            use({ entitySets: { '*': true } });
            const client = await connect(userToken);
            for (const [tool, args] of [
                ['create_entity', { data: { name: 'Not allowed' } }],
                ['update_entity', { key: 19, data: { price: 1 } }],
                ['delete_entity', { key: 19 }]
            ]) {
                const { isError, value } = await call(client, tool, Object.assign({ entitySet: 'Products' }, args));
                expect(isError).toBe(true);
                // the data layer validates references before privileges when it deletes an object
                expect(value.status).toBe(tool === 'delete_entity' ? 409 : 401);
            }
            const { value } = await call(client, 'get_entity', { entitySet: 'Products', key: 19 });
            expect(value.price).toBeGreaterThan(1);
            // use a product which is not referenced by an order
            const admin = await connect(adminToken);
            const { value: { id } } = await call(admin, 'create_entity', { entitySet: 'Products', data: { name: 'Test', model: 'TEST1' } });
            expect((await call(client, 'delete_entity', { entitySet: 'Products', key: id })).value.status).toBe(401);
            expect((await call(admin, 'delete_entity', { entitySet: 'Products', key: id })).isError).toBe(false);
        });

        it('should isolate concurrent users', async () => {
            const [admin, user] = await Promise.all([connect(adminToken), connect(userToken)]);
            const results = await Promise.all(Array.from({ length: 20 }, (_, i) => {
                return call(i % 2 ? admin : user, 'call_function', { entitySet: 'Users', function: 'Me' });
            }));
            results.forEach(({ value }, i) => expect(value.name).toBe(i % 2 ? ADMIN : customer.user));
        });
    });

    describe('queries', () => {
        let client;
        const query = (args) => call(client, 'query_entity_set', args);
        beforeEach(async () => {
            client = await connect(adminToken);
        });

        it('should list and describe entity sets', async () => {
            const list = await call(client, 'list_entity_sets', { search: 'order' });
            expect(list.value.value.map(({ name }) => name)).toContain('Orders');
            const { value } = await call(client, 'describe_entity_set', { entitySet: 'orders' });
            expect(value.name).toBe('Orders');
            expect(value.properties.find(({ name }) => name === 'id').key).toBe(true);
            expect(value.navigationProperties.find(({ name }) => name === 'customer')).toMatchObject({ entitySet: 'People', required: true, immutable: true });
            const users = await call(client, 'describe_entity_set', { entitySet: 'Users' });
            expect(users.value.functions).toEqual([{ name: 'Me', boundTo: 'collection', returns: 'User' }]);
            // actions are not allowed by default
            expect(users.value.actions).toBeUndefined();
        });

        it.each([
            ["contains(name,'Apple')", "contains(name,'Apple') eq true"],
            ["price gt 500 and (startswith(name,'Apple') or endswith(name,'Air'))", "price gt 500 and (startswith(name,'Apple') eq true or endswith(name,'Air') eq true)"],
            ['releaseDate ge 2019-03-01', "releaseDate ge '2019-03-01'"]
        ])('should support standard filter %s', async ($filter, expected) => {
            const { value } = await query({ entitySet: 'Products', $filter, $count: true });
            const { '@odata.count': count } = await api(`Products?$count=true&$filter=${encodeURIComponent(expected)}`, adminToken);
            expect(count).toBeGreaterThan(0);
            expect(count).toBeLessThan(95);
            expect(value['@odata.count']).toBe(count);
        });

        it('should use query options', async () => {
            const { value } = await query({
                entitySet: 'Orders', $top: 2, $orderby: 'orderDate desc', $filter: 'customer/user ne null',
                $expand: 'customer($select=id,user;$expand=user($select=id,name))'
            });
            expect(value.value.length).toBe(2);
            expect(Object.keys(value.value[0].customer.user).sort()).toEqual(['id', 'name']);
            const groups = await query({ entitySet: 'Products', $select: 'category,count(id) as total', $groupby: 'category', $orderby: 'count(id) desc' });
            expect(groups.value.value.length).toBeGreaterThan(5);
        });

        it('should query a navigation property', async () => {
            const { value } = await query({ entitySet: 'People', key: customer.customer, navigationProperty: 'orders', $select: 'id,customer' });
            expect(value.value.length).toBeGreaterThan(0);
            expect(value.value.every((order) => order.customer === customer.customer)).toBe(true);
        });

        it('should explain failures', async () => {
            let result = await query({ entitySet: 'Products', $filter: "nope eq 1 and name eq 'other'" });
            expect(result.isError).toBe(true);
            expect(result.value.message).toMatch(/Unknown properties of "Products": nope\./);
            result = await query({ entitySet: 'Products', $filter: "category in ('Laptops','Desktops')" });
            expect(result.value).toMatchObject({ status: 400, message: expect.stringMatching(/^Invalid query/) });
            result = await query({ entitySet: 'Products', $top: 1000 });
            expect(result.isError).toBe(true);
            result = await call(client, 'get_entity', { entitySet: 'Products', key: 999999 });
            expect(result.value.status).toBe(404);
        });

        it('should limit the size of results', async () => {
            use({ maxResponseSize: 1000 });
            const { value } = await query({ entitySet: 'Products' });
            expect(value.status).toBe(413);
        });

        it('should not call a function by using a key', async () => {
            for (const key of ['Me', 'M.', '.*', '(', '']) {
                const { isError, value } = await call(client, 'get_entity', { entitySet: 'Users', key });
                expect(isError).toBe(true);
                expect(value.status).toBe(400);
            }
        });
    });

    describe('entity set policy', () => {
        it('should hide excluded entity sets', async () => {
            use({ entitySets: { '*': ['read', 'function'], People: false } });
            const client = await connect(adminToken);
            const list = await call(client, 'list_entity_sets', {});
            expect(list.value.value.map(({ name }) => name)).not.toContain('People');
            const describe = await call(client, 'describe_entity_set', { entitySet: 'Orders' });
            expect(describe.value.navigationProperties.map(({ name }) => name)).not.toContain('customer');
            for (const args of [
                { entitySet: 'People' },
                { entitySet: 'Orders', $expand: 'customer' },
                { entitySet: 'Orders', $expand: 'orderedItem,customer($select=id)' },
                { entitySet: 'Orders', $select: 'id,customer/description as test' },
                { entitySet: 'Orders', $filter: "customer/description eq 'Alexis Rees'" },
                { entitySet: 'Orders', $filter: "contains(customer / description,'A')" },
                { entitySet: 'Orders', $orderby: 'customer/description' },
                { entitySet: 'Orders', $filter: "x/customer/description eq 'A'" },
                { entitySet: 'Orders', $select: 'count(id) as total', $groupby: 'customer/description' },
                { entitySet: 'Orders', key: 1, navigationProperty: 'customer' }
            ]) {
                const { isError, value } = await call(client, 'query_entity_set', args);
                expect({ args, isError, status: value.status }).toEqual({ args, isError: true, status: expect.any(Number) });
                expect([403, 404]).toContain(value.status);
            }
            // the content of a string is not a member
            const { isError } = await call(client, 'query_entity_set', { entitySet: 'Orders', $filter: "description eq 'customer'" });
            expect(isError).toBe(false);
        });

        it('should remove data of hidden entity sets which are expanded automatically', async () => {
            use({ entitySets: { Orders: ['read'] } });
            const { value } = await call(await connect(adminToken), 'query_entity_set', { entitySet: 'Orders', $top: 1 });
            expect(value.value[0].id).toBeTruthy();
            expect(value.value[0].orderedItem).toBeUndefined();
        });

        it('should fail for an invalid policy', async () => {
            expect(() => use({ entitySets: { Orders: ['write'] } })).toThrow(/Unknown operation/);
            use({ entitySets: { '*': true, Peolpe: false } });
            await expect(connect(adminToken)).rejects.toThrow();
        });

        it('should never expose hidden models', async () => {
            use({ entitySets: { '*': true } });
            const client = await connect(adminToken);
            const { value } = await call(client, 'query_entity_set', { entitySet: 'UserCredentials' });
            expect(value.status).toBe(404);
        });
    });

    describe('modifications', () => {
        let client;
        beforeEach(async () => {
            use({ entitySets: { '*': ['read', 'function'], Products: ['read', 'create', 'update', 'delete'], Offers: ['read', 'create'], Orders: ['read', 'create'], Users: ['read', 'action'] } });
            client = await connect(adminToken);
        });

        it('should create, update and delete an entity', async () => {
            const data = { name: 'MCP Test', category: 'Laptops', model: 'MCP1', price: 10, releaseDate: '2024-05-01' };
            const { value: { id } } = await call(client, 'create_entity', { entitySet: 'Products', data });
            expect(id).toBeTruthy();
            // a unique constraint must not convert an insert to an update
            const other = await call(client, 'create_entity', { entitySet: 'Products', data: Object.assign({}, data, { price: 0 }) });
            expect(other.value.status).toBe(409);
            await call(client, 'update_entity', { entitySet: 'Products', key: id, data: { price: 20 } });
            const { value } = await call(client, 'get_entity', { entitySet: 'Products', key: id });
            expect(value).toMatchObject({ name: 'MCP Test', price: 20 });
            expect((await call(client, 'delete_entity', { entitySet: 'Products', key: id })).isError).toBe(false);
            expect((await call(client, 'get_entity', { entitySet: 'Products', key: id })).value.status).toBe(404);
        });

        it('should validate data', async () => {
            let result = await call(client, 'create_entity', { entitySet: 'Orders', data: { description: 'test' } });
            expect(result.value.message).toMatch(/Order\.\w+/);
            result = await call(client, 'create_entity', { entitySet: 'Products', data: { id: 19, price: 0 } });
            expect(result.value.status).toBe(400);
            result = await call(client, 'update_entity', { entitySet: 'Products', key: 19, data: { isRelatedTo: { id: 20, $state: 4 } } });
            expect(result.value.message).toBe('Invalid property "$state".');
            result = await call(client, 'update_entity', { entitySet: 'People', key: customer.customer, data: { description: 'test' } });
            expect(result.value.status).toBe(403);
        });

        it('should invoke an action', async () => {
            const { value } = await call(client, 'invoke_action', { entitySet: 'Users', action: 'Echo', parameters: { message: 'hello' } });
            expect(value).toEqual({ message: 'hello', user: ADMIN });
            const result = await call(client, 'invoke_action', { entitySet: 'Users', action: 'Echo' });
            expect(result.value.message).toBe('Parameter "message" is required.');
        });
    });

    it('should use the whole application for service requests', async () => {
        use({ router: testApplication, servicePath: '/api' });
        const client = await connect(userToken);
        const { value } = await call(client, 'query_entity_set', { entitySet: 'Orders', $top: 100 });
        expect(value.value.length).toBeGreaterThan(0);
        expect(value.value.every((order) => order.customer === customer.customer)).toBe(true);
        const result = await call(client, 'get_entity', { entitySet: 'Products', key: 999999 });
        expect(result.value.status).toBe(404);
        use({ router: testApplication, servicePath: '/api', entitySets: { Products: true } });
        const admin = await connect(adminToken);
        const { value: { id } } = await call(admin, 'create_entity', { entitySet: 'Products', data: { name: 'Test', model: 'TEST2' } });
        expect(id).toBeTruthy();
        expect((await call(admin, 'update_entity', { entitySet: 'Products', key: id, data: { price: 5 } })).value.price).toBe(5);
        expect((await call(admin, 'delete_entity', { entitySet: 'Products', key: id })).isError).toBe(false);
    });

    it('should extend the server', async () => {
        const service = dataApplication.getService(McpService);
        service.addTool({
            name: 'my_orders',
            inputSchema: z.object({ top: z.number() }),
            handler: ({ top }, { context }) => context.model('Order').select('id', 'customer').take(top).getItems()
        }).addTool({
            name: 'fail',
            handler: ({ safe }) => {
                throw safe ? new McpToolError('Safe message') : new Error('SELECT secret');
            },
            inputSchema: { type: 'object', properties: { safe: { type: 'boolean' } } }
        }).extend((mcpServer, { context }) => {
            mcpServer.registerResource('me', 'app://me', {}, async (uri) => ({ contents: [{ uri: uri.href, text: context.user.name }] }));
        });
        // configuration must not remove the tools of the application
        use();
        const client = await connect(userToken);
        const orders = await call(client, 'my_orders', { top: 2 });
        expect(orders.value.every((order) => order.customer === customer.customer)).toBe(true);
        expect((await call(client, 'fail', { safe: true })).value.message).toBe('Safe message');
        expect((await call(client, 'fail', {})).value.message).not.toMatch(/secret/);
        const { contents } = await client.readResource({ uri: 'app://me' });
        expect(contents[0].text).toBe(customer.user);
        service.removeTool('my_orders').removeTool('fail');
        service.extensions.length = 0;
    });
});
