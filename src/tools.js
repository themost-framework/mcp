import { parseType } from './catalog';
import { prepareQuery, findUnknownMembers, removeHidden } from './query';
import { McpToolError } from './errors';

const EntitySetSchema = {
    type: 'string',
    description: 'The name of an entity set, as returned by list_entity_sets e.g. Products'
};
const KeySchema = {
    type: ['string', 'integer'],
    description: 'The value of the primary key of the entity'
};
const SelectSchema = {
    type: 'string',
    description: 'OData $select: a comma-separated list of properties e.g. "id,name,customer/name as customer". Always prefer it, in order to get smaller results.'
};
const ExpandSchema = {
    type: 'string',
    description: 'OData $expand: a comma-separated list of navigation properties, optionally with nested options e.g. "customer($select=id,description),orderedItem". ' +
        'If $select is used also, it must include the expanded navigation properties e.g. $select="id,customer" and $expand="customer".'
};

function queryProperties(maxTop) {
    return {
        $filter: {
            type: 'string',
            description: 'OData $filter e.g. "price gt 500 and contains(name,\'Apple\')". Use / to access the properties of a navigation property e.g. "customer/id eq 5". ' +
                'Use "ne" instead of "not", and "or" instead of "in", because these operators are not supported.'
        },
        $select: SelectSchema,
        $expand: ExpandSchema,
        $orderby: { type: 'string', description: 'OData $orderby e.g. "price desc,name"' },
        $groupby: { type: 'string', description: 'Groups results. The available aggregate functions are count, sum and avg e.g. $select="category,count(id) as total" and $groupby="category"' },
        $top: { type: 'integer', minimum: 1, maximum: maxTop, description: `The number of items to return. The default is 25 and the maximum is ${maxTop}.` },
        $skip: { type: 'integer', minimum: 0, description: 'The number of items to skip' },
        $count: { type: 'boolean', description: 'Set to true to get the total number of items also (@odata.count)' }
    };
}

function objectSchema(properties, required) {
    return { type: 'object', properties, required: required || [], additionalProperties: false };
}

function pickQuery(args) {
    return Object.fromEntries(Object.entries(args).filter(([name]) => name.startsWith('$')));
}

/**
 * Executes a query and explains a failure which is caused by unknown properties
 */
async function executeQuery({ catalog, execute }, entitySet, query, request) {
    try {
        return await execute(Object.assign({ query }, request));
    } catch (err) {
        const unknown = entitySet && err.statusCode === 500 ? findUnknownMembers(catalog, entitySet, query) : [];
        if (unknown.length > 0) {
            throw new McpToolError(`Unknown properties of "${entitySet.name}": ${unknown.join(', ')}. Use describe_entity_set to get the available properties.`);
        }
        throw err;
    }
}

// keep descriptions short, because they are being read by agents
function toText(description) {
    const text = (description || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    return text.length > 200 ? `${text.substring(0, 200)}...` : text;
}

const removeEmpty = (item) => Object.fromEntries(Object.entries(item).filter(([, value]) => {
    return value != null && value !== false && value !== '' && (Array.isArray(value) === false || value.length > 0);
}));

/**
 * Converts a service response to a tool result
 */
function toResult(scope, response, entitySet) {
    if (response.status === 204 || response.body == null || response.body.length === 0) {
        return { content: [{ type: 'text', text: 'The operation was completed without returning any data.' }] };
    }
    if (Buffer.isBuffer(response.body)) {
        const mimeType = response.contentType.split(';')[0].trim() || 'application/octet-stream';
        if (/^text\/|xml/i.test(mimeType)) {
            return { content: [{ type: 'text', text: response.body.toString('utf8') }] };
        }
        const data = response.body.toString('base64');
        if (/^image\//i.test(mimeType)) {
            return { content: [{ type: 'image', data, mimeType }] };
        }
        return { content: [{ type: 'resource', resource: { uri: 'attachment:result', mimeType, blob: data } }] };
    }
    const { body } = response;
    if (entitySet && typeof body === 'object') {
        removeHidden(scope.catalog, entitySet, Array.isArray(body.value) ? body.value : body);
    }
    return { content: [{ type: 'text', text: JSON.stringify(body) }] };
}

function toProcedure({ name, bound, parameters, returnType }) {
    return removeEmpty({
        name,
        boundTo: bound,
        parameters: parameters.map((parameter) => removeEmpty({
            name: parameter.name,
            type: parameter.type,
            required: parameter.nullable === false,
            isRequestBody: parameter.fromBody === true
        })),
        returns: returnType
    });
}

/**
 * Finds a function or an action by name
 */
function getProcedure({ catalog }, entitySet, kind, name, key) {
    const bound = key == null ? 'collection' : 'entity';
    const result = catalog.getProcedures(entitySet, kind).find((item) => {
        return item.bound === bound && item.name.toLowerCase() === name.toLowerCase();
    });
    if (result == null) {
        throw new McpToolError(`"${name}" cannot be found in the ${kind} of "${entitySet.name}" which are bound to ${bound === 'entity' ? 'an entity' : 'the collection'}. Use describe_entity_set to get the available ${kind}.`, 404);
    }
    return result;
}

function validateParameters({ parameters }, values) {
    const unknown = Object.keys(values).find((key) => parameters.some(({ name }) => name === key) === false);
    if (unknown != null) {
        throw new McpToolError(`Unknown parameter "${unknown}". Expected ${parameters.map(({ name }) => name).join(', ') || 'no parameters'}.`);
    }
    const missing = parameters.find(({ name, nullable }) => nullable === false && values[name] == null);
    if (missing) {
        throw new McpToolError(`Parameter "${missing.name}" is required.`);
    }
}

/**
 * Validates the data of an entity. Keys that start with $ e.g. $state are used by the data layer
 * for changing the state of an object, so they are not accepted from an agent.
 */
function validateData(data) {
    if (data != null && typeof data === 'object') {
        Object.entries(data).forEach(([key, value]) => {
            if (key.startsWith('$')) {
                throw new McpToolError(`Invalid property "${key}".`);
            }
            validateData(value);
        });
    }
}

/**
 * Returns the default tools
 * @param {{maxTop: number}} options
 * @returns {Array<import('./index').McpTool>}
 */
function createDefaultTools({ maxTop }) {
    const query = queryProperties(maxTop);
    const DataSchema = {
        type: 'object',
        description: 'The properties of the entity. Set a navigation property by using the key of the related entity e.g. { "customer": 5 }',
        additionalProperties: true
    };
    return [
        {
            name: 'list_entity_sets',
            title: 'List entity sets',
            description: 'Lists the entity sets (collections of business objects) of this application and the operations that are allowed for each one. Start from here.',
            inputSchema: objectSchema({
                search: { type: 'string', description: 'Return only entity sets whose name or title contains this text' }
            }),
            annotations: { readOnlyHint: true, openWorldHint: false },
            handler({ search }, { catalog, context }) {
                const text = (search || '').toLowerCase();
                return {
                    value: catalog.getEntitySetNames().map((name) => {
                        const { entityType } = catalog.builder.getEntitySet(name);
                        const model = context.model(entityType.name) || {};
                        return removeEmpty({
                            name,
                            entityType: entityType.name,
                            title: model.title,
                            description: model.description,
                            operations: catalog.getOperations(name)
                        });
                    }).filter(({ name, title }) => `${name} ${title || ''}`.toLowerCase().includes(text))
                };
            }
        },
        {
            name: 'describe_entity_set',
            title: 'Describe entity set',
            description: 'Returns the properties, navigation properties, functions and actions of an entity set. Use it before querying or modifying an entity set for the first time.',
            inputSchema: objectSchema({ entitySet: EntitySetSchema }, ['entitySet']),
            annotations: { readOnlyHint: true, openWorldHint: false },
            handler(args, { catalog }) {
                const entitySet = catalog.getEntitySet(args.entitySet);
                const operations = catalog.getOperations(entitySet.name);
                const attributes = catalog.getAttributes(entitySet);
                const describe = (name) => {
                    const attribute = attributes.find((x) => (x.property || x.name) === name) || {};
                    return {
                        description: toText(attribute.description || attribute.title),
                        key: attribute.primary === true,
                        required: attribute.nullable === false && attribute.primary !== true && attribute.value == null,
                        readonly: attribute.readonly === true,
                        immutable: attribute.editable === false,
                        maxLength: attribute.size
                    };
                };
                const navigationProperties = Array.from(new Set(catalog.getNavigationProperties(entitySet).values()));
                return removeEmpty({
                    name: entitySet.name,
                    entityType: entitySet.entityType.name,
                    operations,
                    properties: catalog.getProperties(entitySet).map(({ name, type }) => removeEmpty(Object.assign({ name, type }, describe(name)))),
                    navigationProperties: navigationProperties.filter(({ visible }) => visible).map(({ name, type, entitySet: target }) => {
                        const { maxLength, ...description } = describe(name); // eslint-disable-line no-unused-vars
                        return removeEmpty(Object.assign({
                            name,
                            entitySet: target && target.name,
                            type: target ? null : type,
                            collection: parseType(type).collection
                        }, description));
                    }),
                    functions: operations.includes('function') ? catalog.getProcedures(entitySet, 'functions').map(toProcedure) : null,
                    actions: operations.includes('action') ? catalog.getProcedures(entitySet, 'actions').map(toProcedure) : null
                });
            }
        },
        {
            name: 'query_entity_set',
            title: 'Query entity set',
            description: 'Queries the entities of an entity set, or the entities related to one of them, by using OData system query options. Returns only the entities that the current user is allowed to read.',
            operation: 'read',
            inputSchema: objectSchema(Object.assign({
                entitySet: EntitySetSchema,
                key: Object.assign({}, KeySchema, { description: 'The key of an entity. Use it together with navigationProperty.' }),
                navigationProperty: { type: 'string', description: 'A navigation property of the entity with the given key, in order to query related entities e.g. orders' }
            }, query), ['entitySet']),
            annotations: { readOnlyHint: true, openWorldHint: false },
            async handler(args, scope) {
                const { catalog } = scope;
                const entitySet = catalog.getEntitySet(args.entitySet, 'read');
                const path = [entitySet.name];
                let target = entitySet;
                if ((args.key == null) !== (args.navigationProperty == null)) {
                    throw new McpToolError('Use key and navigationProperty together. Use get_entity to get an entity by key.');
                }
                if (args.navigationProperty != null) {
                    const navigationProperty = catalog.getNavigationProperties(entitySet).get(args.navigationProperty.toLowerCase());
                    if (navigationProperty == null || navigationProperty.visible === false) {
                        throw new McpToolError(`"${args.navigationProperty}" is not a navigation property of "${entitySet.name}".`, 404);
                    }
                    path.push(catalog.validateKey(entitySet, args.key), navigationProperty.name);
                    target = navigationProperty.entitySet;
                }
                let options = pickQuery(args);
                if (target) {
                    options = await prepareQuery(scope, target, options);
                }
                return toResult(scope, await executeQuery(scope, target, options, { path }), target);
            }
        },
        {
            name: 'get_entity',
            title: 'Get entity',
            description: 'Gets an entity by key.',
            operation: 'read',
            inputSchema: objectSchema({ entitySet: EntitySetSchema, key: KeySchema, $select: SelectSchema, $expand: ExpandSchema }, ['entitySet', 'key']),
            annotations: { readOnlyHint: true, openWorldHint: false },
            async handler(args, scope) {
                const { catalog } = scope;
                const entitySet = catalog.getEntitySet(args.entitySet, 'read');
                const options = await prepareQuery(scope, entitySet, pickQuery(args));
                return toResult(scope, await executeQuery(scope, entitySet, options, {
                    path: [entitySet.name, catalog.validateKey(entitySet, args.key)]
                }), entitySet);
            }
        },
        {
            name: 'call_function',
            title: 'Call function',
            description: 'Calls a function of an entity set. A function returns data and does not modify anything. System query options are available when a function returns entities.',
            operation: 'function',
            inputSchema: objectSchema(Object.assign({
                entitySet: EntitySetSchema,
                key: Object.assign({}, KeySchema, { description: 'The key of the entity, for functions bound to an entity' }),
                function: { type: 'string', description: 'The name of the function, as returned by describe_entity_set' },
                parameters: { type: 'object', description: 'The parameters of the function', additionalProperties: true }
            }, query), ['entitySet', 'function']),
            annotations: { readOnlyHint: true, openWorldHint: false },
            async handler(args, scope) {
                const { catalog, execute } = scope;
                const entitySet = catalog.getEntitySet(args.entitySet, 'function');
                const func = getProcedure(scope, entitySet, 'functions', args.function, args.key);
                const parameters = args.parameters || {};
                validateParameters(func, parameters);
                let options = pickQuery(args);
                if (func.returns.entitySet) {
                    options = await prepareQuery(scope, func.returns.entitySet, options);
                } else if (Object.keys(options).length > 0) {
                    throw new McpToolError(`Function "${func.name}" does not return entities, so system query options are not supported.`);
                }
                const path = args.key == null ? [entitySet.name, func.name] : [entitySet.name, catalog.validateKey(entitySet, args.key), func.name];
                return toResult(scope, await execute({ path, query: Object.assign({}, parameters, options) }), func.returns.entitySet);
            }
        },
        {
            name: 'create_entity',
            title: 'Create entity',
            description: 'Creates a new entity and returns it.',
            operation: 'create',
            inputSchema: objectSchema({ entitySet: EntitySetSchema, data: DataSchema }, ['entitySet', 'data']),
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
            async handler({ entitySet: name, data }, scope) {
                const { catalog, context, execute, revive } = scope;
                const entitySet = catalog.getEntitySet(name, 'create');
                validateData(data);
                const model = context.model(entitySet.entityType.name);
                if (Object.prototype.hasOwnProperty.call(data, model.primaryKey)) {
                    throw new McpToolError(`Property "${model.primaryKey}" is the key of the entity and cannot be set. Use update_entity to modify an existing entity.`);
                }
                // POST /:entitySet updates an existing entity when a unique constraint matches,
                // so find the state of the object before creating it
                for (let current = model; current != null; current = current.base()) {
                    // important: use a copy because the operation sets the key of the object
                    if (await inferState(current, revive(data)) !== 1) {
                        throw new McpToolError(`An entity with the same unique values already exists in "${entitySet.name}".`, 409);
                    }
                }
                return toResult(scope, await execute({ method: 'POST', path: [entitySet.name], body: revive(data) }), entitySet);
            }
        },
        {
            name: 'update_entity',
            title: 'Update entity',
            description: 'Updates an existing entity. Only the given properties are modified.',
            operation: 'update',
            inputSchema: objectSchema({ entitySet: EntitySetSchema, key: KeySchema, data: DataSchema }, ['entitySet', 'key', 'data']),
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
            async handler({ entitySet: name, key, data }, scope) {
                const { catalog, execute, revive } = scope;
                const entitySet = catalog.getEntitySet(name, 'update');
                validateData(data);
                return toResult(scope, await execute({
                    method: 'POST',
                    path: [entitySet.name, catalog.validateKey(entitySet, key)],
                    body: revive(data)
                }), entitySet);
            }
        },
        {
            name: 'delete_entity',
            title: 'Delete entity',
            description: 'Deletes an entity permanently. This operation cannot be undone.',
            operation: 'delete',
            inputSchema: objectSchema({ entitySet: EntitySetSchema, key: KeySchema }, ['entitySet', 'key']),
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
            async handler({ entitySet: name, key }, scope) {
                const { catalog, execute } = scope;
                const entitySet = catalog.getEntitySet(name, 'delete');
                return toResult(scope, await execute({
                    method: 'DELETE',
                    path: [entitySet.name, catalog.validateKey(entitySet, key)]
                }), entitySet);
            }
        },
        {
            name: 'invoke_action',
            title: 'Invoke action',
            description: 'Invokes an action of an entity set. An action may modify data or start a process.',
            operation: 'action',
            inputSchema: objectSchema({
                entitySet: EntitySetSchema,
                key: Object.assign({}, KeySchema, { description: 'The key of the entity, for actions bound to an entity' }),
                action: { type: 'string', description: 'The name of the action, as returned by describe_entity_set' },
                parameters: { type: 'object', description: 'The parameters of the action', additionalProperties: true }
            }, ['entitySet', 'action']),
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
            async handler(args, scope) {
                const { catalog, execute, revive } = scope;
                const entitySet = catalog.getEntitySet(args.entitySet, 'action');
                const action = getProcedure(scope, entitySet, 'actions', args.action, args.key);
                const parameters = args.parameters || {};
                validateData(parameters);
                let body = parameters;
                const [first] = action.parameters;
                if (action.parameters.length === 1 && first.fromBody && Object.keys(parameters).join() === first.name) {
                    // a parameter which is the request body may be wrapped by its name
                    body = parameters[first.name];
                } else if (action.parameters.some(({ fromBody }) => fromBody) === false) {
                    validateParameters(action, parameters);
                }
                const path = args.key == null ? [entitySet.name, action.name] : [entitySet.name, catalog.validateKey(entitySet, args.key), action.name];
                return toResult(scope, await execute({ method: 'POST', path, body: revive(body) }), action.returns.entitySet);
            }
        }
    ];
}

function inferState(model, data) {
    return new Promise((resolve, reject) => {
        model.inferState(data, (err, state) => err ? reject(err) : resolve(state));
    });
}

export { createDefaultTools };
