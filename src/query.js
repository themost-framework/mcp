import { McpToolError } from './errors';

/**
 * Splits an expression by using the given separator and ignores separators inside parentheses or string literals
 * @param {string} expr
 * @param {string} separator
 * @returns {Array<string>}
 */
function splitExpression(expr, separator) {
    const result = [];
    let depth = 0;
    let quoted = false;
    let start = 0;
    for (let i = 0; i < expr.length; i++) {
        const c = expr[i];
        if (c === "'") {
            quoted = !quoted;
        } else if (quoted === false) {
            if (c === '(') {
                depth++;
            } else if (c === ')') {
                depth--;
            } else if (c === separator && depth === 0) {
                result.push(expr.substring(start, i));
                start = i + 1;
            }
        }
    }
    if (depth !== 0 || quoted) {
        throw new McpToolError(`Invalid expression "${expr}". Parentheses or quotes are not balanced.`);
    }
    result.push(expr.substring(start));
    return result.map((item) => item.trim()).filter((item) => item.length > 0);
}

/**
 * Walks through a member path e.g. customer/user/name and validates that it does not use a hidden entity type
 * @returns {*} The entity set of the last navigation property, if any
 */
function resolvePath(catalog, entitySet, path) {
    const segments = path.split(/[/.]/);
    let current = entitySet;
    for (let i = 0; i < segments.length; i++) {
        const navigationProperty = catalog.getNavigationProperties(current).get(segments[i].toLowerCase());
        if (navigationProperty == null) {
            // the rest of the path starts from an unknown member, e.g. a variable, so it cannot be resolved.
            const hidden = segments.slice(i).find((segment) => catalog.getHiddenNames().has(segment.toLowerCase()));
            if (segments.length > 1 && hidden) {
                throw new McpToolError(`Property "${hidden}" cannot be used in "${path}".`, 403);
            }
            return;
        }
        if (navigationProperty.visible === false) {
            throw new McpToolError(`Property "${segments[i]}" of "${current.name}" is not available.`, 403);
        }
        current = navigationProperty.entitySet;
        if (current == null) {
            return;
        }
    }
    return current;
}

function validateMembers(catalog, entitySet, expr) {
    const text = expr.replace(/'(?:[^']|'')*'/g, "''");
    (text.match(/[$_\p{L}][$\w\p{L}]*(?:\s*[/.]\s*[$_\p{L}][$\w\p{L}]*)*/gu) || []).forEach((path) => {
        resolvePath(catalog, entitySet, path.replace(/\s+/g, ''));
    });
}

function validateExpand(catalog, entitySet, expr) {
    splitExpression(expr, ',').forEach((item) => {
        const match = /^([^()\s]+)\s*(?:\(([\s\S]*)\))?$/.exec(item);
        const target = match && resolvePath(catalog, entitySet, match[1]);
        if (target == null) {
            throw new McpToolError(`Invalid $expand. "${match ? match[1] : item}" is not a navigation property of "${entitySet.name}".`);
        }
        splitExpression(match[2] || '', ';').forEach((option) => {
            const index = option.indexOf('=');
            validateQuery(catalog, target, { [option.substring(0, index).trim()]: option.substring(index + 1) });
        });
    });
}

/**
 * Validates that system query options do not refer to entity types which are not available to agents.
 * The privileges of the data layer are still applied to whatever passes this validation.
 * @param {import('./catalog').EntityCatalog} catalog
 * @param {*} entitySet
 * @param {*} query
 */
function validateQuery(catalog, entitySet, query) {
    Object.entries(query).forEach(([name, value]) => {
        if (typeof value !== 'string') {
            return;
        }
        if (name === '$expand') {
            return validateExpand(catalog, entitySet, value);
        }
        validateMembers(catalog, entitySet, value);
    });
}

/**
 * Finds the end of a method call
 * @param {string} expr
 * @param {number} start The index of the opening parenthesis
 */
function findCallEnd(expr, start) {
    let depth = 0;
    let quoted = false;
    for (let i = start; i < expr.length; i++) {
        if (expr[i] === "'") {
            quoted = !quoted;
        } else if (quoted === false && expr[i] === '(') {
            depth++;
        } else if (quoted === false && expr[i] === ')' && --depth === 0) {
            return i;
        }
    }
    return -1;
}

/**
 * Converts standard OData expressions to those supported by @themost/query, because agents use the standard:
 * - a boolean method is always compared to a value: contains(name,'a') => contains(name,'a') eq true
 * - a date is always a string: dateCreated ge 2024-01-01 => dateCreated ge '2024-01-01'. The original expression
 *   does not fail, because it is a subtraction, and returns wrong results.
 * @param {string} expr
 * @returns {string}
 */
function normalizeExpression(expr) {
    let result = expr.split(/('(?:[^']|'')*')/).map((part, index) => {
        // odd parts are string literals
        return index % 2 ? part : part.replace(/(?<![\w-])\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?(?![\w-])/g, "'$&'");
    }).join('');
    const re = /'(?:[^']|'')*'|\b(?:contains|startswith|endswith)\s*\(/gi;
    let match;
    while ((match = re.exec(result)) !== null) {
        if (match[0].startsWith("'")) {
            continue;
        }
        const end = findCallEnd(result, match.index + match[0].length - 1);
        if (end >= 0 && /^\s*(eq|ne)\b/i.test(result.substring(end + 1)) === false) {
            result = `${result.substring(0, end + 1)} eq true${result.substring(end + 1)}`;
        }
    }
    return result;
}

const Keywords = ['eq', 'ne', 'gt', 'ge', 'lt', 'le', 'and', 'or', 'not', 'in', 'add', 'sub', 'mul', 'div', 'mod', 'null', 'true', 'false', 'as', 'asc', 'desc', '$it'];

/**
 * Returns the members that do not belong to the given entity set, in order to help an agent to fix a query that failed
 */
function findUnknownMembers(catalog, entitySet, query) {
    const members = catalog.getProperties(entitySet).map(({ name }) => name.toLowerCase())
        .concat(Array.from(catalog.getNavigationProperties(entitySet).keys()));
    const text = ['$filter', '$select', '$orderby', '$groupby'].map((name) => query[name] || '').join(' , ')
        .replace(/'(?:[^']|'')*'/g, "''");
    const aliases = Array.from(text.matchAll(/\sas\s+(\w+)/gi)).map((match) => match[1].toLowerCase());
    const known = members.concat(aliases, Keywords);
    const names = (text.match(/(?<![\w/.$])[$_\p{L}][$\w\p{L}]*(?!\s*\(|[$\w\p{L}])/gu) || []);
    return Array.from(new Set(names)).filter((name) => known.includes(name.toLowerCase()) === false);
}

/**
 * Prepares system query options for the service router
 * @param {*} scope
 * @param {*} entitySet
 * @param {*} query
 * @returns {Promise<*>}
 */
async function prepareQuery({ catalog, context }, entitySet, query) {
    const result = Object.assign({}, query);
    ['$filter', '$expand'].forEach((name) => {
        if (result[name]) {
            result[name] = normalizeExpression(result[name]);
        }
    });
    validateQuery(catalog, entitySet, result);
    // parse expressions without executing them, in order to return syntax errors
    const { $filter, $select, $orderby, $groupby } = result;
    const params = Object.fromEntries(Object.entries({ $filter, $select, $orderby, $groupby }).filter(([, value]) => value));
    try {
        await new Promise((resolve, reject) => {
            context.model(entitySet.entityType.name).filter(params, (err) => err ? reject(err) : resolve());
        });
    } catch (err) {
        if (err.code == null && err.statusCode == null) {
            throw new McpToolError(`Invalid query. ${err.message}`);
        }
        throw err;
    }
    return result;
}

/**
 * Removes data of hidden entity types, e.g. those added by automatically expanded attributes
 */
function removeHidden(catalog, entitySet, data) {
    if (entitySet == null || data == null || typeof data !== 'object') {
        return data;
    }
    if (Array.isArray(data)) {
        data.forEach((item) => removeHidden(catalog, entitySet, item));
        return data;
    }
    const navigationProperties = catalog.getNavigationProperties(entitySet);
    Object.keys(data).forEach((key) => {
        const navigationProperty = navigationProperties.get(key.toLowerCase());
        if (navigationProperty && data[key] != null && typeof data[key] === 'object') {
            if (navigationProperty.visible === false) {
                delete data[key];
            } else {
                removeHidden(catalog, navigationProperty.entitySet, data[key]);
            }
        }
    });
    return data;
}

export { prepareQuery, normalizeExpression, findUnknownMembers, removeHidden };
