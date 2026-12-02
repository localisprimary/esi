import fs from 'fs'
import path from 'path'
import { fileURLToPath, pathToFileURL } from 'url'
import camelcase from 'camelcase'
import assert from 'assert'
import { generateReadme, type MethodInfo } from './generate-readme.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SCHEMA_URL = 'https://esi.evetech.net/meta/openapi.json'
const TYPES_FILE = path.join(__dirname, '../src/types.ts')
const CLIENT_FILE = path.join(__dirname, '../src/client.ts')

export interface OpenAPISchema {
  paths?: Record<string, PathItem>
  headers?: Record<string, HeaderDefinition>
  components?: {
    schemas?: Record<string, Schema>
    headers?: Record<string, HeaderDefinition>
    parameters?: Record<string, Parameter>
  }
}

interface HeaderDefinition {
  description?: string
  schema?: Schema
}

interface PathItem {
  [method: string]: Operation
}

interface Operation {
  operationId?: string
  summary?: string
  description?: string
  parameters?: Parameter[]
  responses?: Record<string, Response>
  requestBody?: RequestBody
}

interface Parameter {
  name: string
  in: 'query' | 'path' | 'header' | 'cookie'
  required?: boolean
  description?: string
  schema?: Schema
}

interface Response {
  content?: {
    'application/json'?: {
      schema?: Schema
    }
  }
  headers?: Record<string, HeaderRef>
}

interface HeaderRef {
  $ref?: string
  description?: string
  schema?: Schema
}

interface RequestBody {
  required?: boolean
  content?: {
    'application/json'?: {
      schema?: Schema
    }
  }
}

type SchemaType =
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'array'
  | 'object'
  | 'null'

export interface Schema {
  type?: SchemaType | SchemaType[]
  properties?: Record<string, Schema>
  required?: string[]
  items?: Schema
  enum?: string[]
  oneOf?: Schema[]
  $ref?: string
  description?: string
  additionalProperties?: boolean | Schema
}

export interface LoadedSchema {
  schema: OpenAPISchema
  compatibilityDate: string
}

interface QueryParam {
  name: string
  type: string
  required: boolean
  description?: string
}

interface ResponseHeader {
  name: string
  description?: string
}

const SUPPORTED_HTTP_METHODS = ['get', 'post', 'put', 'delete']

function extractRefName(ref: string): string {
  const name = ref.split('/').pop()
  assert(name, `Invalid $ref: ${ref}`)
  return name
}

export function getSuccessResponse(
  responses: Record<string, Response> | undefined
): Response | undefined {
  if (!responses) return undefined

  const explicitSuccess = Object.entries(responses)
    .filter(([status]) => /^2\d{2}$/.test(status))
    .toSorted(([left], [right]) => Number(left) - Number(right))[0]?.[1]

  if (explicitSuccess) return explicitSuccess

  const rangeSuccess = Object.entries(responses).find(([status]) =>
    /^2xx$/i.test(status)
  )?.[1]

  return rangeSuccess || Object.values(responses)[0]
}

// ESI rejects dates in the future in UTC-11. Request today's date in that
// offset, then stamp the resolved date so the generated client asks for
// exactly the API version its types were generated from.
export async function loadSchema(
  requestedDate = new Date(Date.now() - 11 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10)
): Promise<LoadedSchema> {
  console.log(
    `Fetching OpenAPI schema from ${SCHEMA_URL} for compatibility date ${requestedDate}...`
  )

  const response = await fetch(SCHEMA_URL, {
    headers: { 'X-Compatibility-Date': requestedDate },
  })
  if (!response.ok) {
    throw new Error(`Failed to fetch schema: HTTP ${response.status}`)
  }

  const compatibilityDate = response.headers.get('x-compatibility-date')
  if (!compatibilityDate || !/^\d{4}-\d{2}-\d{2}$/.test(compatibilityDate)) {
    throw new Error(
      `Schema response has a missing or invalid X-Compatibility-Date header: ${compatibilityDate}`
    )
  }

  return {
    schema: (await response.json()) as OpenAPISchema,
    compatibilityDate,
  }
}

export function generateTypes(schema: OpenAPISchema): string {
  console.log('Generating TypeScript types...')

  let types = `// Auto-generated TypeScript types for EVE ESI API
export interface EsiResponse<TData, THeaders = Record<string, string>> {
  data: TData;
  status: number;
  headers: THeaders;
}

export interface EsiError {
  error: string;
  status: number;
}

`

  // Track which schema components have been generated to avoid duplicates
  const generatedSchemaComponents = new Set<string>()

  if (schema.components?.parameters) {
    for (const [parameterName, parameterDef] of Object.entries(
      schema.components.parameters
    )) {
      const headerType = getTypeScriptType(
        parameterDef.schema || { type: 'string' }
      )
      types += `export type ${parameterName} = ${headerType};\n`
      // Add parameter names to the set to avoid generating them again as schema components
      generatedSchemaComponents.add(parameterName)
    }
    types += '\n'
  }

  // Skip generating schema component types - only generate transformed response types

  // Generate response types and parameter types for each operation with transformed names
  if (schema.paths) {
    for (const [pathTemplate, pathObj] of Object.entries(schema.paths)) {
      for (const [method, methodObj] of Object.entries(pathObj)) {
        if (!SUPPORTED_HTTP_METHODS.includes(method.toLowerCase())) continue

        const transformedOperationId = transformOperationId(
          getOperationId(pathTemplate, method, methodObj),
          pathTemplate
        )

        // Generate response type
        const successResponse = getSuccessResponse(methodObj.responses)
        const responseSchema =
          successResponse?.content?.['application/json']?.schema
        if (responseSchema) {
          types += generateResponseType(
            transformedOperationId,
            responseSchema,
            schema,
            generatedSchemaComponents
          )
        }

        // Generate parameter type
        types += generateParameterType(
          transformedOperationId,
          pathTemplate,
          methodObj,
          schema,
          generatedSchemaComponents
        )

        // Generate response header type
        types += generateResponseHeaderType(
          transformedOperationId,
          methodObj,
          schema
        )
      }
    }
  }

  return types
}

function generateSchemaComponentIfNeeded(
  refName: string,
  fullSchema: OpenAPISchema,
  generatedSchemaComponents: Set<string>
): string {
  if (generatedSchemaComponents.has(refName)) return ''

  const referencedSchema = fullSchema.components?.schemas?.[refName]
  if (!referencedSchema) return ''

  generatedSchemaComponents.add(refName)
  return generateTypeFromSchema(
    refName,
    referencedSchema,
    fullSchema,
    generatedSchemaComponents
  )
}

function generateResponseType(
  operationName: string,
  responseSchema: Schema,
  fullSchema: OpenAPISchema,
  generatedSchemaComponents: Set<string>
): string {
  let result = ''

  if (responseSchema.$ref) {
    const refName = extractRefName(responseSchema.$ref)
    const originalSchema = fullSchema.components?.schemas?.[refName]
    if (originalSchema) {
      return generateTypeFromSchema(
        `${operationName}Response`,
        originalSchema,
        fullSchema,
        generatedSchemaComponents
      )
    }
  } else if (responseSchema.type === 'array' && responseSchema.items?.$ref) {
    const refName = extractRefName(responseSchema.items.$ref)
    result += generateSchemaComponentIfNeeded(
      refName,
      fullSchema,
      generatedSchemaComponents
    )
    result += `export type ${operationName}Response = ${refName}[];\n\n`
    return result
  } else {
    collectAndGenerateReferencedSchemas(
      responseSchema,
      fullSchema,
      generatedSchemaComponents,
      schemaType => {
        result += schemaType
      }
    )
  }

  result += `export type ${operationName}Response = ${getTypeScriptType(responseSchema)};\n\n`
  return result
}

function buildTypeDefinition(name: string, schema: Schema): string {
  if (
    schema.type === 'object' &&
    (!schema.properties || Object.keys(schema.properties).length === 0)
  ) {
    return `export type ${name} = ${getTypeScriptType(schema)};\n\n`
  }

  if (schema.type === 'object') {
    let type = `export interface ${name} {\n`
    if (schema.properties) {
      for (const [propName, propSchema] of Object.entries(schema.properties)) {
        const optional = schema.required?.includes(propName) ? '' : '?'
        type += `  ${propName}${optional}: ${getTypeScriptType(propSchema)};\n`
      }
    }
    type += '}\n\n'
    return type
  }

  if (schema.type === 'array') {
    assert(schema.items)
    return `export type ${name} = ${getTypeScriptType(schema.items)}[];\n\n`
  }

  return `export type ${name} = ${getTypeScriptType(schema)};\n\n`
}

function generateTypeFromSchema(
  name: string,
  schema: Schema,
  fullSchema?: OpenAPISchema,
  generatedSchemaComponents?: Set<string>
): string {
  let result = ''

  // First, recursively generate any referenced schema components
  if (fullSchema && generatedSchemaComponents) {
    collectAndGenerateReferencedSchemas(
      schema,
      fullSchema,
      generatedSchemaComponents,
      schemaType => {
        result += schemaType
      }
    )
  }

  result += buildTypeDefinition(name, schema)
  return result
}

function collectAndGenerateReferencedSchemas(
  schema: Schema,
  fullSchema: OpenAPISchema,
  generatedSchemaComponents: Set<string>,
  onGenerate: (schemaType: string) => void
): void {
  if (schema.$ref) {
    const refName = extractRefName(schema.$ref)
    if (!generatedSchemaComponents.has(refName)) {
      const referencedSchema = fullSchema.components?.schemas?.[refName]
      if (referencedSchema) {
        generatedSchemaComponents.add(refName)
        collectAndGenerateReferencedSchemas(
          referencedSchema,
          fullSchema,
          generatedSchemaComponents,
          onGenerate
        )
        onGenerate(buildTypeDefinition(refName, referencedSchema))
      }
    }
    return
  }

  if (schema.type === 'object' && schema.properties) {
    for (const propSchema of Object.values(schema.properties)) {
      collectAndGenerateReferencedSchemas(
        propSchema,
        fullSchema,
        generatedSchemaComponents,
        onGenerate
      )
    }
  }

  if (
    schema.type === 'object' &&
    typeof schema.additionalProperties === 'object'
  ) {
    collectAndGenerateReferencedSchemas(
      schema.additionalProperties,
      fullSchema,
      generatedSchemaComponents,
      onGenerate
    )
  }

  if (schema.type === 'array' && schema.items) {
    collectAndGenerateReferencedSchemas(
      schema.items,
      fullSchema,
      generatedSchemaComponents,
      onGenerate
    )
  }

  for (const variant of schema.oneOf ?? []) {
    collectAndGenerateReferencedSchemas(
      variant,
      fullSchema,
      generatedSchemaComponents,
      onGenerate
    )
  }
}

export function getTypeScriptType(schema: Schema): string {
  if (!schema) return 'unknown'

  if (schema.$ref) {
    return extractRefName(schema.$ref)
  }

  if (schema.oneOf?.length) {
    return schema.oneOf.map(variant => getTypeScriptType(variant)).join(' | ')
  }

  if (Array.isArray(schema.type)) {
    return schema.type
      .map(type => getTypeScriptType({ ...schema, type }))
      .join(' | ')
  }

  switch (schema.type) {
    case 'null':
      return 'null'
    case 'string':
      return schema.enum ? schema.enum.map(v => `'${v}'`).join(' | ') : 'string'
    case 'number':
    case 'integer':
      return 'number'
    case 'boolean':
      return 'boolean'
    case 'array':
      assert(schema.items)
      return `(${getTypeScriptType(schema.items)})[]`
    case 'object':
      if (schema.properties) {
        const props = Object.entries(schema.properties)
          .map(([key, value]) => {
            const optional = schema.required?.includes(key) ? '' : '?'
            return `${key}${optional}: ${getTypeScriptType(value)}`
          })
          .join('; ')
        return `{ ${props} }`
      }
      if (typeof schema.additionalProperties === 'object') {
        return `Record<string, ${getTypeScriptType(schema.additionalProperties)}>`
      }
      return 'Record<string, unknown>'
    default:
      return 'unknown'
  }
}

function assertNoConflict(
  usedNames: Set<string>,
  name: string,
  operationName: string,
  source: string
): void {
  if (usedNames.has(name)) {
    throw new Error(
      `Parameter name conflict in ${operationName}: ${source} '${name}' would be overwritten`
    )
  }
  usedNames.add(name)
}

function getRequestBodySchema(
  methodObj: Operation,
  schema: OpenAPISchema
): Schema | undefined {
  const bodySchema =
    methodObj.requestBody?.content?.['application/json']?.schema
  if (!bodySchema?.$ref) return bodySchema

  // Resolve referenced object bodies so their properties can be flattened.
  const referenced =
    schema.components?.schemas?.[extractRefName(bodySchema.$ref)]
  return referenced?.type === 'object' && referenced.properties
    ? referenced
    : bodySchema
}

function generateParameterType(
  operationName: string,
  pathTemplate: string,
  methodObj: Operation,
  schema: OpenAPISchema,
  generatedSchemaComponents: Set<string>
): string {
  const pathParams = extractPathParams(pathTemplate)
  const queryParams = extractQueryParams(methodObj.parameters || [], schema)
  const requestBodySchema = getRequestBodySchema(methodObj, schema)

  let referencedTypes = ''
  const collectReferences = (paramSchema: Schema | undefined) => {
    if (!paramSchema) return
    collectAndGenerateReferencedSchemas(
      paramSchema,
      schema,
      generatedSchemaComponents,
      schemaType => {
        referencedTypes += schemaType
      }
    )
  }

  for (const param of methodObj.parameters || []) {
    const resolved = resolveParameter(param, schema)
    if (resolved.in === 'query') collectReferences(resolved.schema)
  }
  collectReferences(requestBodySchema)

  const allParamTypes: string[] = []
  const usedParamNames = new Set<string>()

  for (const param of pathParams) {
    assertNoConflict(usedParamNames, param, operationName, 'path parameter')
    allParamTypes.push(`${param}: number | string`)
  }

  for (const param of queryParams) {
    assertNoConflict(
      usedParamNames,
      param.name,
      operationName,
      'query parameter'
    )
    const optional = param.required ? '' : '?'
    allParamTypes.push(`${param.name}${optional}: ${param.type}`)
  }

  if (requestBodySchema) {
    if (requestBodySchema.type === 'object' && requestBodySchema.properties) {
      for (const [propName, propSchema] of Object.entries(
        requestBodySchema.properties
      )) {
        assertNoConflict(
          usedParamNames,
          propName,
          operationName,
          'body property'
        )
        const optional = requestBodySchema.required?.includes(propName)
          ? ''
          : '?'
        allParamTypes.push(
          `${propName}${optional}: ${getTypeScriptType(propSchema)}`
        )
      }
    } else {
      assertNoConflict(usedParamNames, 'body', operationName, 'body parameter')
      allParamTypes.push(`body: ${getTypeScriptType(requestBodySchema)}`)
    }
  }

  if (allParamTypes.length === 0) {
    return referencedTypes
  }

  return `${referencedTypes}export interface ${operationName}Params {\n  ${allParamTypes.join(';\n  ')};\n}\n\n`
}

function generateResponseHeaderType(
  operationName: string,
  methodObj: Operation,
  schema: OpenAPISchema
): string {
  const successResponse = getSuccessResponse(methodObj.responses)
  if (!successResponse) return ''

  const responseHeaders = extractResponseHeaders(successResponse, schema)
  if (responseHeaders.length === 0) return ''

  const headerTypes = responseHeaders.map(header => `'${header.name}'?: string`)

  return `export interface ${operationName}ResponseHeaders {\n  ${headerTypes.join(';\n  ')};\n}\n\n`
}

function generateJSDoc(methodObj: Operation, pathTemplate: string): string {
  const description = methodObj.description || methodObj.summary

  if (!description) {
    return '' // Don't generate JSDoc if there's no description
  }

  // Generate API Explorer link using the original operation ID
  const operationId =
    methodObj.operationId || `${pathTemplate.replace(/[^a-zA-Z0-9]/g, '_')}`
  const apiExplorerUrl = `https://developers.eveonline.com/api-explorer#/operations/${operationId}`

  return `  /**\n   * ${description.replaceAll(/\n\n/g, '\n\n   * ')}\n\n   * @see ${apiExplorerUrl}\n   */\n`
}

export function generateClient(
  schema: OpenAPISchema,
  compatibilityDate: string
): {
  client: string
  methods: MethodInfo[]
} {
  console.log('Generating API client...')
  const methods: MethodInfo[] = []

  let client = `// Auto-generated API client for EVE ESI API
/* eslint-disable @typescript-eslint/no-explicit-any */
import type * as Types from './types.js';
import {
  createCacheEntry,
  createCacheKey,
  esiMemoryCache,
  isFresh,
  refreshCacheEntry,
} from './cache.js';

const COMPATIBILITY_DATE = '${compatibilityDate}';

export class EsiClient {
  private readonly baseUrl: string = 'https://esi.evetech.net';
  private readonly userAgent: string = 'localisprimary/esi';
  private readonly token?: string;
  private readonly useRequestHeaders: boolean;
  private readonly cacheEnabled: boolean;

  constructor(options: {
    userAgent: string
    token?: string
    useRequestHeaders?: boolean
    cache?: boolean
  }) {
    this.token = options.token
    this.useRequestHeaders = options.useRequestHeaders ?? true;
    this.cacheEnabled = options.cache ?? true;

    if (options.userAgent?.length) {
      this.userAgent += \` \${options.userAgent}\`
    } else {
      throw new Error('@localisprimary/esi: No user agent provided to constructor')
    }
  }

  private async request<TData, THeaders>(
    method: string,
    path: string,
    params?: Record<string, any>,
    body?: any
  ): Promise<Types.EsiResponse<TData, THeaders>> {
    const url = new URL(path, this.baseUrl);

    if (params) {
      Object.entries(params).forEach(([key, value]) => {
        if (value !== undefined) {
          const values = Array.isArray(value) ? value : [value];
          values.forEach(item => url.searchParams.append(key, String(item)));
        }
      });
    }

    if (!this.useRequestHeaders) {
      url.searchParams.append('user_agent', this.userAgent);
      url.searchParams.append('compatibility_date', COMPATIBILITY_DATE);

      if (this.token) {
        url.searchParams.append('token', this.token);
      }
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Compatibility-Date': COMPATIBILITY_DATE,
      'X-User-Agent': this.userAgent,
    };

    if (this.token) {
      headers['Authorization'] = \`Bearer \${this.token}\`;
    }

    const getResponse = async (etag?: string) => {
      const requestHeaders = etag
        ? { ...headers, 'If-None-Match': etag }
        : headers
      const response = await fetch(url.toString(), {
        method,
        headers: this.useRequestHeaders ? requestHeaders : undefined,
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const responseText = await response.text()
      const responseHeaders = Object.fromEntries(
        response.headers.entries()
      ) as Record<string, string>

      if (response.status === 304) {
        return { response, responseText, headers: responseHeaders }
      }

      if (!response.ok) {
        let error = 'Request failed'
        if (responseText) {
          try {
            const errorData = JSON.parse(responseText)
            error = errorData.error || error
          } catch {}
        }
        throw {
          error,
          status: response.status,
        } as Types.EsiError
      }

      return { response, responseText, headers: responseHeaders }
    }

    if (method === 'GET' && this.cacheEnabled) {
      const key = await createCacheKey(url.toString(), COMPATIBILITY_DATE, this.token)
      const cached = esiMemoryCache.get(key)
      if (cached && isFresh(cached)) {
        return cached.response as Types.EsiResponse<TData, THeaders>
      }

      const result = await esiMemoryCache.getOrCreate(key, async () => {
        const existing = esiMemoryCache.get(key)
        if (existing && isFresh(existing)) return existing.response

        const fetched = await getResponse(existing?.etag)
        if (fetched.response.status === 304 && existing) {
          const refreshed = refreshCacheEntry(existing, fetched.headers)
          if (refreshed) {
            esiMemoryCache.set(key, refreshed)
            return refreshed.response
          }
          esiMemoryCache.delete(key)
          return existing.response
        }

        if (fetched.response.status === 304) {
          throw {
            error: 'Received 304 Not Modified without a cached response',
            status: 304,
          } as Types.EsiError
        }

        const response = {
          data: fetched.responseText ? JSON.parse(fetched.responseText) : undefined,
          status: fetched.response.status,
          headers: fetched.headers,
        }
        const entry = createCacheEntry(response)
        if (entry) esiMemoryCache.set(key, entry)
        return response
      })

      return result as Types.EsiResponse<TData, THeaders>
    }

    const fetched = await getResponse()
    const data = fetched.responseText ? JSON.parse(fetched.responseText) : undefined

    return {
      data: data as TData,
      status: fetched.response.status,
      headers: fetched.headers as THeaders,
    }
  }

`

  // Generate methods for each endpoint
  if (schema.paths) {
    for (const [pathTemplate, pathObj] of Object.entries(schema.paths)) {
      for (const [method, methodObj] of Object.entries(pathObj)) {
        if (!SUPPORTED_HTTP_METHODS.includes(method.toLowerCase())) continue

        const methodResult = generateMethod(
          pathTemplate,
          method,
          methodObj,
          schema
        )
        client += methodResult.code
        methods.push(methodResult.methodInfo)
      }
    }
  }

  client += '}\n\nexport default EsiClient;\n'
  return { client, methods }
}

function generateMethod(
  pathTemplate: string,
  method: string,
  methodObj: Operation,
  schema: OpenAPISchema
): { code: string; methodInfo: MethodInfo } {
  const operationId = getOperationId(pathTemplate, method, methodObj)
  const transformedOperationId = transformOperationId(operationId, pathTemplate)
  const methodName = camelcase(transformedOperationId, {
    preserveConsecutiveUppercase: true,
  })
  const pathParams = extractPathParams(pathTemplate)
  const queryParams = extractQueryParams(methodObj.parameters || [], schema)
  const requestBodySchema = getRequestBodySchema(methodObj, schema)

  const hasParams =
    pathParams.length > 0 || queryParams.length > 0 || requestBodySchema
  const hasRequiredParams =
    pathParams.length > 0 ||
    queryParams.some(param => param.required) ||
    requestBodySchema

  // Build method signature
  let paramsArg = ''
  if (hasParams) {
    const optionalMarker = hasRequiredParams ? '' : '?'
    paramsArg = `params${optionalMarker}: Types.${transformedOperationId}Params`
  }

  const responseType = getResponseType(
    methodObj.responses,
    transformedOperationId
  )

  const successResponse = getSuccessResponse(methodObj.responses)
  const hasResponseHeaders =
    successResponse &&
    extractResponseHeaders(successResponse, schema).length > 0

  const jsdoc = generateJSDoc(methodObj, pathTemplate)
  const methodSignature = `async ${methodName}(${paramsArg}) {\n`

  // Build path with parameter substitution
  let interpolatedPath = pathTemplate
  for (const param of pathParams) {
    interpolatedPath = interpolatedPath.replace(
      `{${param}}`,
      `\${params.${param}}`
    )
  }

  let methodBody = `    const path = \`${interpolatedPath}\`;\n`

  // Build query params object
  if (queryParams.length > 0) {
    const queryParamsObj = queryParams
      .map(p => `${p.name}: params.${p.name}`)
      .join(', ')
    if (hasRequiredParams) {
      methodBody += `    const queryParams = { ${queryParamsObj} };\n`
    } else {
      methodBody += `    const queryParams = params ? { ${queryParamsObj} } : undefined;\n`
    }
  }

  // Build body object
  if (requestBodySchema) {
    if (requestBodySchema.type === 'object' && requestBodySchema.properties) {
      const bodyProps = Object.keys(requestBodySchema.properties)
        .map(propName => `${propName}: params.${propName}`)
        .join(', ')
      methodBody += `    const body = { ${bodyProps} };\n`
    } else {
      methodBody += `    const body = params.body;\n`
    }
  }

  // Build return statement
  const responseTypeArg = responseType ? `Types.${responseType}` : 'undefined'
  const headerTypeArg = hasResponseHeaders
    ? `, Types.${transformedOperationId}ResponseHeaders`
    : ''
  const queryArg = queryParams.length > 0 ? 'queryParams' : 'undefined'
  const bodyArg = requestBodySchema ? 'body' : 'undefined'

  methodBody += `    return this.request<${responseTypeArg}${headerTypeArg}>('${method.toUpperCase()}', path, ${queryArg}, ${bodyArg});\n`
  methodBody += '  }\n\n'

  const code = jsdoc + '  ' + methodSignature + methodBody

  const description = methodObj.description || methodObj.summary || ''
  const apiExplorerUrl = `https://developers.eveonline.com/api-explorer#/operations/${operationId}`

  return {
    code,
    methodInfo: { name: methodName, description, apiExplorerUrl },
  }
}

function extractPathParams(path: string): string[] {
  const matches = path.match(/{([^}]+)}/g)
  return matches ? matches.map(match => match.slice(1, -1)) : []
}

function resolveParameter(
  param: Parameter | { $ref: string },
  schema: OpenAPISchema
): Parameter {
  if ('$ref' in param) {
    const refPath = param.$ref.replace('#/components/parameters/', '')
    const resolvedParam = schema.components?.parameters?.[refPath]
    if (!resolvedParam) {
      throw new Error(`Could not resolve parameter reference: ${param.$ref}`)
    }
    return resolvedParam as Parameter
  }
  return param as Parameter
}

function extractQueryParams(
  parameters: Parameter[],
  schema: OpenAPISchema
): QueryParam[] {
  return parameters
    .map(param => resolveParameter(param, schema))
    .filter(param => param.in === 'query')
    .map(param => ({
      name: param.name,
      type: getTypeScriptType(param.schema || { type: 'string' }),
      required: param.required || false,
      description: param.description || param.schema?.description,
    }))
}

function extractResponseHeaders(
  response: Response,
  schema: OpenAPISchema
): ResponseHeader[] {
  if (!response.headers) return []

  return Object.entries(response.headers).map(([headerName, headerRef]) => {
    let description: string | undefined

    if (headerRef.$ref) {
      const refName = headerRef.$ref.replace('#/components/headers/', '')
      const headerDef = schema.components?.headers?.[refName]
      if (!headerDef) {
        throw new Error(`Could not resolve header reference: ${headerRef.$ref}`)
      }
      description = headerDef.description
    } else {
      description = headerRef.description
    }

    return {
      name: headerName.toLowerCase(),
      description,
    }
  })
}

function getResponseType(
  responses: Record<string, Response> | undefined,
  transformedOperationId: string
): string | undefined {
  const successResponse = getSuccessResponse(responses)
  if (successResponse?.content?.['application/json']?.schema) {
    return `${transformedOperationId}Response`
  }
}

export function transformOperationId(
  operationId: string,
  pathTemplate?: string
): string {
  // Remove redundant plurals and Id suffixes to make method names more human-friendly
  // GetAlliancesAllianceIdContactsLabels -> GetAllianceContactsLabels
  // GetCharactersCharacterIdAgentsResearch -> GetCharacterAgentsResearch
  // GetCharactersCharacterIdContractsContractIdBids -> GetCharacterContractBids

  const override = OPERATION_NAME_OVERRIDES[operationId]
  if (override) return override

  let transformed = operationId

  // Handle specific pattern for contracts ending with ContractId that have distinguishing suffixes
  // GetContractsPublicBidsContractId -> GetContractsPublicBids
  // GetContractsPublicItemsContractId -> GetContractsPublicItems
  transformed = transformed.replace(/ContractId$/g, '')

  // Handle specific patterns where we have [PluralNoun][SingularNoun]Id
  // Match patterns like "AlliancesAllianceId", "CharactersCharacterId", etc.
  transformed = transformed.replace(/([A-Z][a-z]+)s([A-Z][a-z]+)Id/g, '$2')

  // Collapse a doubled singular owner from singular route prefixes
  // GetCorporationCorporationIdMiningExtractions -> GetCorporationMiningExtractions
  transformed = transformed.replace(/([A-Z][a-z]+)\1Id/g, '$1')

  // Remove trailing Id when it doesn't add meaning and there's a following word
  transformed = transformed.replace(/Id([A-Z][a-z]+)/g, '$1')

  // Newer ESI operation IDs use Listing/Detail suffixes instead of Id tokens
  // GetFreelanceJobsListing -> GetFreelanceJobs
  // GetFreelanceJobsDetail -> GetFreelanceJob
  transformed = transformed.replace(/Listing$/, '').replace(/sDetail$/, '')

  // Singularize the owner of newer owner-scoped routes to match older names
  // GetCharactersAccessLists (/characters/{character_id}/...) -> GetCharacterAccessLists
  if (
    pathTemplate &&
    /^\/(characters|corporations|alliances)\/\{/.test(pathTemplate)
  ) {
    transformed = transformed.replace(
      /^(Get|Post|Put|Delete)(Character|Corporation|Alliance)s(?=[A-Z])/,
      '$1$2'
    )
  }

  // Singularize plural collection segments that are followed by an ID in the
  // path and by another word in the name, matching GetCharacterContractBids
  // GetCorporationProjectsContributors -> GetCorporationProjectContributors
  if (pathTemplate) {
    const segments = pathTemplate.split('/')
    for (const [index, segment] of segments.entries()) {
      if (!segments[index + 1]?.startsWith('{') || !segment.endsWith('s')) {
        continue
      }
      const plural = segment
        .split(/[-_]/)
        .map(word => word.charAt(0).toUpperCase() + word.slice(1))
        .join('')
      transformed = transformed.replace(
        new RegExp(`${plural}(?=[A-Z])`),
        plural.slice(0, -1)
      )
    }
  }

  return transformed
}

// Operation IDs whose path parameters cannot be collapsed by the rules above
const OPERATION_NAME_OVERRIDES: Record<string, string> = {
  GetCharactersCharacterIdCalendarEventId: 'GetCharacterCalendarEvent',
  PutCharactersCharacterIdCalendarEventId: 'PutCharacterCalendarEvent',
  GetCharactersCharacterIdMailMailId: 'GetCharacterMailMessage',
  PutCharactersCharacterIdMailMailId: 'PutCharacterMailMessage',
  DeleteCharactersCharacterIdMailMailId: 'DeleteCharacterMailMessage',
  GetMarketsGroupsMarketGroupId: 'GetMarketsGroup',
  GetContractsPublicRegionId: 'GetContractsPublicRegion',
  GetKillmailsKillmailIdKillmailHash: 'GetKillmail',
  GetDogmaDynamicItemsTypeIdItemId: 'GetDogmaDynamicItem',
  GetCorporationsCorporationIdWalletsDivisionJournal:
    'GetCorporationWalletJournal',
  GetCorporationsCorporationIdWalletsDivisionTransactions:
    'GetCorporationWalletTransactions',
}

function getOperationId(
  pathTemplate: string,
  method: string,
  methodObj: Operation
): string {
  return (
    methodObj.operationId ||
    `${method}${pathTemplate.replace(/[^a-zA-Z0-9]/g, '_')}`
  )
}

export function assertUniqueOperationNames(schema: OpenAPISchema): void {
  const seen = new Map<string, string>()

  for (const [pathTemplate, pathObj] of Object.entries(schema.paths ?? {})) {
    for (const [method, methodObj] of Object.entries(pathObj)) {
      if (!SUPPORTED_HTTP_METHODS.includes(method.toLowerCase())) continue

      const operationId = getOperationId(pathTemplate, method, methodObj)
      const name = transformOperationId(operationId, pathTemplate)
      const location = `${method.toUpperCase()} ${pathTemplate}`
      const existing = seen.get(name)
      if (existing) {
        throw new Error(
          `Operation name collision: ${location} and ${existing} both map to ${name}`
        )
      }
      seen.set(name, location)
    }
  }
}

async function main(): Promise<void> {
  try {
    const { schema, compatibilityDate } = await loadSchema()
    console.log(`Using compatibility date ${compatibilityDate}`)
    assertUniqueOperationNames(schema)

    const types = generateTypes(schema)
    fs.writeFileSync(TYPES_FILE, types)
    console.log('Generated types.ts')

    const { client, methods } = generateClient(schema, compatibilityDate)
    fs.writeFileSync(CLIENT_FILE, client)
    console.log('Generated client.ts')

    generateReadme(methods)

    console.log('Generation complete!')
  } catch (error) {
    console.error('Error generating client:', error)
    process.exit(1)
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main()
}
