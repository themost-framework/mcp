/**
 * An error whose message is safe to be returned to an agent
 */
class McpToolError extends Error {
    /**
     * @param {string} message
     * @param {number=} statusCode
     */
    constructor(message, statusCode) {
        super(message);
        this.name = 'McpToolError';
        this.statusCode = statusCode || 400;
    }
}

export { McpToolError };
