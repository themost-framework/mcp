import { McpToolError } from './errors';

const Operations = ['read', 'function', 'create', 'update', 'delete', 'action'];
const DefaultEntitySets = { '*': ['read', 'function'] };

/**
 * Validates and normalizes the entity set policy e.g. { '*': [ 'read' ], 'Orders': true, 'Users': false }
 * @param {*} entitySets
 * @returns {Map<string, Array<string>>}
 */
function parsePolicy(entitySets) {
    const policy = new Map();
    Object.entries(entitySets || DefaultEntitySets).forEach(([name, value]) => {
        let operations = value;
        if (value === true) {
            operations = Operations;
        } else if (value === false) {
            operations = [];
        }
        if (Array.isArray(operations) === false) {
            throw new TypeError(`Invalid MCP configuration. The operations of "${name}" must be a boolean or an array.`);
        }
        const unknown = operations.find((operation) => Operations.includes(operation) === false);
        if (unknown != null) {
            throw new TypeError(`Invalid MCP configuration. Unknown operation "${unknown}" for "${name}". Expected one of ${Operations.join(', ')}.`);
        }
        policy.set(name.toLowerCase(), operations);
    });
    return policy;
}

/**
 * Extracts the name of an entity type e.g. Collection(Order) => Order
 * @param {string} type
 */
function parseType(type) {
    const match = /^Collection\((.+)\)$/.exec(type);
    const name = match ? match[1] : type;
    return {
        name: /^Edm\./.test(name) ? name : name.split('.').pop(),
        collection: match != null
    };
}

/**
 * Describes the entity sets which are available to agents. The source of truth is the model builder
 * of the application. A model which is hidden, or an entity set which is excluded by the given policy,
 * does not exist for an agent.
 */
class EntityCatalog {
    /**
     * @param {import('@themost/data').ODataModelBuilder} builder
     * @param {import('@themost/data').DataContext} context
     * @param {Map<string, Array<string>>} policy
     */
    constructor(builder, context, policy) {
        this.builder = builder;
        this.context = context;
        this.policy = policy;
        this.navigation = new Map();
    }

    static async create(builder, context, policy) {
        const catalog = new EntityCatalog(builder, context, policy);
        const { entityContainer } = await builder.getEdm();
        catalog.names = entityContainer.entitySet.map(({ name }) => name);
        // fail if policy contains an unknown entity set because a typo may expose data unexpectedly
        const names = catalog.names.map((name) => name.toLowerCase());
        for (const name of policy.keys()) {
            if (name !== '*' && names.includes(name) === false) {
                throw new Error(`Invalid MCP configuration. Entity set "${name}" cannot be found or is hidden.`);
            }
        }
        return catalog;
    }

    /**
     * @param {string} name
     * @returns {Array<string>}
     */
    getOperations(name) {
        return this.policy.get(name.toLowerCase()) || this.policy.get('*') || [];
    }

    /**
     * @returns {Array<string>} The names of the available entity sets
     */
    getEntitySetNames() {
        return this.names.filter((name) => this.getOperations(name).length > 0).sort();
    }

    /**
     * Finds an entity set and validates that the given operation is allowed
     * @param {string} name
     * @param {string=} operation
     * @returns {import('@themost/data').EntitySetConfiguration}
     */
    getEntitySet(name, operation) {
        // important: compare names as strings because ODataModelBuilder.getEntitySet() handles them as patterns
        const find = this.getEntitySetNames().find((item) => item.toLowerCase() === String(name).toLowerCase());
        if (find == null) {
            throw new McpToolError(`Entity set "${name}" cannot be found. Use list_entity_sets to get the available entity sets.`, 404);
        }
        if (operation && this.getOperations(find).includes(operation) === false) {
            throw new McpToolError(`Operation "${operation}" is not allowed for entity set "${find}".`, 403);
        }
        return this.builder.getEntitySet(find);
    }

    /**
     * Finds the entity set of an entity type
     * @param {string} type
     * @returns {{entitySet: *=, visible: boolean}} An entity type is not visible if its entity set is not available for reading
     */
    resolveType(type) {
        const { name } = parseType(type);
        if (/^Edm\./.test(name) || this.builder.hasEntity(name) === false) {
            // this is a primitive or an untyped value
            return { visible: true };
        }
        const entitySet = this.builder.getEntityTypeEntitySet(name);
        if (entitySet == null || this.names.includes(entitySet.name) === false) {
            return { visible: false };
        }
        return { entitySet, visible: this.getOperations(entitySet.name).includes('read') };
    }

    getProperties(entitySet) {
        const ignored = entitySet.getEntityTypeIgnoredPropertyList();
        return Object.values(entitySet.getEntityTypePropertyList()).filter(({ name }) => ignored.includes(name) === false);
    }

    /**
     * Returns the navigation properties of an entity set by name, including hidden ones
     * @returns {Map<string, {name: string, type: string, entitySet: *=, visible: boolean}>}
     */
    getNavigationProperties(entitySet) {
        let result = this.navigation.get(entitySet.name);
        if (result == null) {
            result = new Map();
            Object.values(entitySet.getEntityTypeNavigationPropertyList()).forEach(({ name, type }) => {
                result.set(name.toLowerCase(), Object.assign({ name, type }, this.resolveType(type)));
            });
            // an attribute may be used by its original name also
            this.getAttributes(entitySet).forEach(({ name, property }) => {
                if (property && result.has(property.toLowerCase())) {
                    result.set(name.toLowerCase(), result.get(property.toLowerCase()));
                }
            });
            this.navigation.set(entitySet.name, result);
        }
        return result;
    }

    /**
     * Returns the lower-cased names of all navigation properties which refer to a type that is not visible
     * @returns {Set<string>}
     */
    getHiddenNames() {
        if (this.hiddenNames == null) {
            this.hiddenNames = new Set();
            this.names.forEach((name) => {
                this.getNavigationProperties(this.builder.getEntitySet(name)).forEach(({ visible }, key) => {
                    if (visible === false) {
                        this.hiddenNames.add(key);
                    }
                });
            });
        }
        return this.hiddenNames;
    }

    getAttributes(entitySet) {
        const model = this.context.model(entitySet.entityType.name);
        return model ? model.attributes : [];
    }

    /**
     * Returns the functions or actions of an entity set, including those bound to a base type
     * @param {*} entitySet
     * @param {'functions'|'actions'} kind
     */
    getProcedures(entitySet, kind) {
        const { entityType } = entitySet;
        const map = (bound) => (item) => {
            const returnType = item.returnCollectionType || item.returnType;
            const parameters = item.parameters.filter(({ name }) => name !== 'bindingParameter');
            return {
                name: item.name,
                bound,
                parameters,
                returnType: item.returnCollectionType ? `Collection(${returnType})` : returnType,
                returns: returnType ? this.resolveType(returnType) : { visible: true },
                // a stream parameter requires a file upload
                available: parameters.every(({ type }) => type !== 'Edm.Stream')
            };
        };
        return entityType.collection[kind].map(map('collection'))
            .concat(entityType[kind].map(map('entity')))
            .filter(({ returns, available }) => returns.visible && available);
    }

    /**
     * Validates an entity key. The service router looks for functions and actions before it looks for an entity
     * and it handles the given segment as a pattern, so a key must never match any of them.
     */
    validateKey(entitySet, key) {
        const { collection } = entitySet.entityType;
        let match;
        try {
            const re = new RegExp(`^${key}$`, 'i');
            match = collection.functions.concat(collection.actions).some(({ name }) => re.test(name));
        } catch {
            match = true;
        }
        if (match || String(key).length === 0) {
            throw new McpToolError(`"${key}" is not a valid key of entity set "${entitySet.name}".`);
        }
        return String(key);
    }
}

export { EntityCatalog, parsePolicy, parseType, Operations };
