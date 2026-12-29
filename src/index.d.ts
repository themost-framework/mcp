import { RequestHandler, Request } from 'express';
import { ApplicationService } from '@themost/common';
import { DataContext } from '@themost/data';
import { ExpressDataApplication } from '@themost/express';
import { McpServer, CallToolResult, ToolAnnotations } from '@modelcontextprotocol/server';

export declare type McpOperation = 'read' | 'function' | 'create' | 'update' | 'delete' | 'action';

export declare interface McpOptions {
    /** The path of the MCP endpoint, relative to the path where the router is mounted. The default is /mcp */
    path?: string;
    /** The name of the server. The default is settings/app/title of application configuration */
    name?: string;
    version?: string;
    /** Instructions for agents */
    instructions?: string;
    /**
     * The operations that agents may use for each entity set. "*" refers to any other entity set.
     * The default is { "*": [ "read", "function" ] }
     */
    entitySets?: { [entitySet: string]: boolean | McpOperation[] };
    /** The authentication middleware of the application e.g. passport.authenticate('bearer', { session: false }) */
    authenticate?: RequestHandler;
    /** Accept requests without a user. The default is false */
    allowAnonymous?: boolean;
    /** The public url of the MCP endpoint e.g. https://api.example.com/mcp. Access tokens should be issued for this resource. */
    resource?: string;
    /** The issuers of the OAuth 2.0 authorization servers which are trusted by the application */
    authorizationServers?: string[];
    /** The scopes that a client should ask for */
    scopes?: string[];
    /** The host names of browser-based clients. localhost is always allowed */
    allowedOrigins?: string[];
    /** The maximum value of $top. The default is 100 */
    maxTop?: number;
    /** The maximum size of a service response in bytes. The default is 262144 */
    maxResponseSize?: number;
    /**
     * An express router or application for handling the OData requests of tools.
     * The default is the service router of the application.
     */
    router?: { handle: (...args: any[]) => any };
    /** The path of the service router e.g. /api. It is being used only if router is set */
    servicePath?: string;
}

export declare interface McpServiceRequest {
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
    /** The segments of the path e.g. [ 'Orders', '5', 'customer' ] */
    path: string[];
    query?: { [name: string]: any };
    body?: any;
}

export declare interface McpServiceResponse {
    status: number;
    contentType: string;
    body: any;
}

export declare interface McpScope {
    /** The HTTP request being served */
    req: Request;
    /** The data context of the request, which has the authenticated user */
    context: DataContext;
    service: McpService;
    /** Executes an OData request in-process, on behalf of the current user */
    execute(request: McpServiceRequest): Promise<McpServiceResponse>;
    /** Returns a copy of the given data by converting date strings to dates */
    revive(data: any): any;
    /** Internal */
    catalog: any;
}

export declare interface McpTool<T = any> {
    name: string;
    title?: string;
    description?: string;
    /** A JSON schema or a standard schema e.g. zod */
    inputSchema?: any;
    annotations?: ToolAnnotations;
    /** Omit this tool if this operation is not allowed for any entity set */
    operation?: McpOperation;
    /** Returns a tool result, or any value that is going to be serialized as JSON */
    handler(args: T, scope: McpScope): CallToolResult | Promise<CallToolResult> | any;
}

export declare class McpService extends ApplicationService {
    constructor(app: ExpressDataApplication);
    readonly options: McpOptions;
    configure(options?: McpOptions): this;
    addTool<T = any>(tool: McpTool<T>): this;
    removeTool(name: string): this;
    extend(callable: (server: McpServer, scope: McpScope) => void | Promise<void>): this;
    createScope(req: Request): Promise<McpScope>;
    createServer(req: Request): Promise<McpServer>;
}

/** An error whose message is returned to the agent */
export declare class McpToolError extends Error {
    constructor(message: string, statusCode?: number);
    statusCode: number;
}

/**
 * Returns a middleware which serves a remote MCP server for the given data application.
 * Add it to the root of an express application.
 */
export declare function mcpRouter(app: ExpressDataApplication, options?: McpOptions): RequestHandler;
