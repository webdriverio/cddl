import camelcase from 'camelcase'
import { parse, print, types } from 'recast'
import typescriptParser from 'recast/parsers/typescript.js'

import {
    getRegexpPattern,
    isCDDLArray,
    isGroup,
    isNamedGroupReference,
    isLiteralWithValue,
    isNativeTypeWithOperator,
    isUnNamedProperty,
    isPropertyReference,
    isRange,
    isRangeKeyProperty,
    isVariable,
    pascalCase,
    type Assignment,
    type NativeTypeWithOperator,
    type PropertyType,
    type PropertyReference,
    type Property,
    type Array,
    type Operator
} from 'cddl'

import { pkg } from './constants.js'

const b = types.builders
const NATIVE_TYPES: Record<string, any> = {
    any: b.tsAnyKeyword(),
    number: b.tsNumberKeyword(),
    integer: b.tsNumberKeyword(),
    int: b.tsNumberKeyword(),
    uint: b.tsNumberKeyword(),
    nint: b.tsNumberKeyword(),
    unsigned: b.tsNumberKeyword(),
    float: b.tsNumberKeyword(),
    float16: b.tsNumberKeyword(),
    float32: b.tsNumberKeyword(),
    float64: b.tsNumberKeyword(),
    'float16-32': b.tsNumberKeyword(),
    'float32-64': b.tsNumberKeyword(),
    bool: b.tsBooleanKeyword(),
    false: b.tsBooleanKeyword(),
    true: b.tsBooleanKeyword(),
    bstr: b.tsTypeReference(b.identifier('Uint8Array')),
    bytes: b.tsTypeReference(b.identifier('Uint8Array')),
    str: b.tsStringKeyword(),
    text: b.tsStringKeyword(),
    tstr: b.tsStringKeyword(),
    range: b.tsNumberKeyword(),
    undefined: b.tsUndefinedKeyword(),
    nil: b.tsNullKeyword(),
    null: b.tsNullKeyword()
}
const RECORD_KEY_TYPES = new Set([
    'int', 'uint', 'nint', 'integer', 'unsigned', 'number',
    'float', 'float16', 'float32', 'float64', 'float16-32', 'float32-64',
    'str', 'text', 'tstr'
])
type ObjectEntry = types.namedTypes.TSCallSignatureDeclaration | types.namedTypes.TSConstructSignatureDeclaration | types.namedTypes.TSIndexSignature | types.namedTypes.TSMethodSignature | types.namedTypes.TSPropertySignature
type ObjectBody = ObjectEntry[]
type TSTypeKind = types.namedTypes.TSAsExpression['typeAnnotation']
export type FieldCase = 'camel' | 'snake'
type TransformSettings = Required<TransformOptions>
const IDENTIFIER_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/

export interface TransformOptions {
    useUnknown?: boolean
    fieldCase?: FieldCase
}

export function transform (assignments: Assignment[], options?: TransformOptions) {
    const transformOptions: TransformSettings = {
        useUnknown: false,
        fieldCase: 'camel',
        ...options
    }

    if (transformOptions.useUnknown) {
        NATIVE_TYPES.any = b.tsUnknownKeyword()
    } else {
        NATIVE_TYPES.any = b.tsAnyKeyword()
    }

    let ast = parse(
        `// compiled with https://www.npmjs.com/package/cddl2ts v${pkg.version}`,
        {
            parser: typescriptParser,
            sourceFileName: 'cddl2Ts.ts',
            sourceRoot: process.cwd()
        }
    ) satisfies types.namedTypes.File

    for (const assignment of assignments) {
        const statement = parseAssignment(assignment, transformOptions)
        if (!statement) {
            continue
        }
        ast.program.body.push(statement)
    }
    return print(ast).code
}

function getAssignmentComments (assignment: Assignment) {
    return assignment.Comments.map((c) => b.commentLine(` ${c.Content}`, true))
}

function exportWithComments (
    declaration: types.namedTypes.TSTypeAliasDeclaration
        | types.namedTypes.TSInterfaceDeclaration
) {
    const expr = b.exportDeclaration(false, declaration)
    expr.comments = declaration.comments
    declaration.comments = []
    return expr
}

function isRecordKeyProperty (prop: Property) {
    return RECORD_KEY_TYPES.has(prop.Name) || isRangeKeyProperty(prop)
}

function getRecordKeyTSType (prop: Property) {
    return isRangeKeyProperty(prop) ? b.tsNumberKeyword() : NATIVE_TYPES[prop.Name]
}

function isExtensibleRecordProperty (prop: Property) {
    if (isUnNamedProperty(prop)) {
        return false
    }
    if (isRangeKeyProperty(prop)) {
        return true
    }
    return prop.Occurrence.m === Infinity &&
        (!prop.HasCut || typeof prop.KeyType === 'string') &&
        RECORD_KEY_TYPES.has(prop.Name)
}

function extractRefTarget (
    node: unknown,
    allowNestedFallback = false
): { name: string, genericArgs?: (PropertyType | PropertyType[])[] } | undefined {
    if (typeof node === 'string') {
        return { name: node }
    }
    if (!node || typeof node !== 'object') {
        return undefined
    }
    if (Array.isArray(node)) {
        if (node.length === 0 || typeof node[0] === 'string') {
            return undefined
        }
        return extractRefTarget(node[0], true)
    }
    if (isGroup(node) && Array.isArray(node.Properties)) {
        return undefined
    }
    if (isNamedGroupReference(node)) {
        const ref = node as PropertyReference
        return { name: String(ref.Value || ref.Type), genericArgs: ref.GenericArguments }
    }
    if (isUnNamedProperty(node as Property)) {
        const prop = node as Property
        if (isNamedGroupReference(prop.Type)) {
            const ref = prop.Type as PropertyReference
            return { name: String(ref.Value || ref.Type), genericArgs: ref.GenericArguments }
        }
        if (isGroup(prop.Type) && prop.Type.Properties && prop.Type.Properties.length === 1) {
            const subProp = prop.Type.Properties[0] as Property
            if (isNamedGroupReference(subProp.Type)) {
                const ref = subProp.Type as PropertyReference
                return { name: String(ref.Value || ref.Type), genericArgs: ref.GenericArguments }
            }
            if (Array.isArray(subProp.Type) && subProp.Type.length === 1 && isNamedGroupReference(subProp.Type[0])) {
                const ref = subProp.Type[0] as PropertyReference
                return { name: String(ref.Value || ref.Type), genericArgs: ref.GenericArguments }
            }
        }
        if (allowNestedFallback && prop.Type && typeof prop.Type === 'object' && !Array.isArray(prop.Type)) {
            const inner = prop.Type as Record<string, unknown>
            const innerFallback = inner.Value || inner.Type
            if (typeof innerFallback === 'string') {
                return {
                    name: innerFallback,
                    genericArgs: inner.GenericArguments as (PropertyType | PropertyType[])[] | undefined
                }
            }
        }
        return undefined
    }
    if (allowNestedFallback) {
        const obj = node as Record<string, unknown>
        const fallback = obj.Value || obj.Type
        if (typeof fallback === 'string') {
            return { name: fallback, genericArgs: obj.GenericArguments as (PropertyType | PropertyType[])[] | undefined }
        }
    }
    return undefined
}

function createTypeParameterDeclaration (params?: string[]) {
    if (!params || params.length === 0) {
        return null
    }
    return b.tsTypeParameterDeclaration(
        params.map((param) => b.tsTypeParameter(pascalCase(param)))
    )
}

function createTypeReference (
    name: string,
    genericArgs: (PropertyType | PropertyType[])[] | undefined,
    options: TransformSettings
) {
    const typeParams = genericArgs && genericArgs.length > 0
        ? b.tsTypeParameterInstantiation(
            genericArgs.map((arg) => {
                if (Array.isArray(arg)) {
                    const members = flattenUnionMembers(arg.map((item) => parseUnionType(item, options)))
                    return members.length === 1 ? members[0] : b.tsUnionType(members)
                }
                return parseUnionType(arg, options)
            })
        )
        : null
    return b.tsTypeReference(b.identifier(pascalCase(name)), typeParams)
}

function toSnakeCase (name: string) {
    return name
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
        .replace(/[^A-Za-z0-9_$]+/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_+|_+$/g, '')
        .toLowerCase()
}

function formatFieldName (name: string, fieldCase: FieldCase) {
    return fieldCase === 'snake'
        ? toSnakeCase(name)
        : camelcase(name)
}

function createPropertyKey (name: string, options: TransformSettings) {
    const fieldName = formatFieldName(name, options.fieldCase)
    return IDENTIFIER_PATTERN.test(fieldName)
        ? b.identifier(fieldName)
        : b.stringLiteral(fieldName)
}

function parseAssignment (assignment: Assignment, options: TransformSettings) {
    if (isVariable(assignment)) {
        const propType = Array.isArray(assignment.PropertyType)
            ? assignment.PropertyType
            : [assignment.PropertyType]

        const id = b.identifier(pascalCase(assignment.Name))

        let typeParameters: any
        // @ts-expect-error e.g. "js-int = -9007199254740991..9007199254740991"
        if (propType.length === 1 && propType[0].Type === 'range') {
            typeParameters = b.tsNumberKeyword()
        } else {
            typeParameters = b.tsUnionType(flattenUnionMembers(propType.map((prop) => parseUnionType(prop, options))))
        }

        const expr = b.tsTypeAliasDeclaration(id, typeParameters)
        expr.typeParameters = createTypeParameterDeclaration(assignment.GenericParameters)
        expr.comments = getAssignmentComments(assignment)
        return exportWithComments(expr)
    }

    if (isGroup(assignment)) {
        const id = b.identifier(pascalCase(assignment.Name))

        /**
         * Check if we have choices in the group (arrays of Properties)
         */
        const properties = assignment.Properties
        const hasChoices = properties.some(p => Array.isArray(p))

        if (hasChoices) {
            // Flatten static properties and collect choices
            const staticProps: Property[] = []
            const intersections: any[] = []

            for (let i = 0; i < properties.length; i++) {
                const prop = properties[i]
                if (Array.isArray(prop)) {
                    // It's a choice (Union)
                    // prop is Property[] where each Property is an option
                    // CDDL parser appends the last choice element as a subsequent property
                    // so we need to grab it and merge it into the union
                    const choiceOptions = [...prop]
                    const nextProp = properties[i + 1]

                    if (nextProp && !Array.isArray(nextProp)) {
                        choiceOptions.push(nextProp)
                        i++ // Skip next property
                    }

                    const choiceTypes = choiceOptions.map(p => {
                        // If p is a group reference (Name ''), it's a TypeReference
                        // e.g. SessionAutodetectProxyConfiguration // SessionDirectProxyConfiguration
                        // The parser sometimes wraps it in an array, sometimes not (if inside a choice)
                        const typeVal = Array.isArray(p.Type) ? p.Type[0] : p.Type

                        if (isUnNamedProperty(p)) {
                            // Handle un-named properties (bare types) in choices.
                            // Native types / literals
                            if (isNamedGroupReference(typeVal)) {
                                return createTypeReference(
                                    typeVal.Value || typeVal.Type,
                                    (typeVal as PropertyReference).GenericArguments,
                                    options
                                )
                            }
                            return parseUnionType(typeVal, options)
                       }
                        // Otherwise it is an object literal with this property
                        return b.tsTypeLiteral(parseObjectType([p], options))
                    })
                    intersections.push(b.tsUnionType(choiceTypes))
                } else {
                    staticProps.push(prop)
                }
            }

            if (staticProps.length > 0) {
                // Check if we have mixins in static props
                const mixins = staticProps.filter(isUnNamedProperty)
                const ownProps = staticProps.filter(p => !isUnNamedProperty(p))

                if (ownProps.length > 0) {
                    intersections.unshift(b.tsTypeLiteral(parseObjectType(ownProps, options)))
                }

                for (const mixin of mixins) {
                    if (Array.isArray(mixin.Type) && mixin.Type.length > 1) {
                         const choices = mixin.Type.map((type) => parseUnionType(type, options))
                         intersections.push(b.tsUnionType(choices))
                    } else {
                        const typeVal = Array.isArray(mixin.Type) ? mixin.Type[0] : mixin.Type
                        if (isNamedGroupReference(typeVal)) {
                            intersections.push(createTypeReference(
                                typeVal.Value,
                                (typeVal as PropertyReference).GenericArguments,
                                options
                            ))
                        }
                    }
                }
            }

            // If only one intersection element, return it directly
            // If multiple, return Intersection
            let value: any
            if (intersections.length === 0) {
                value = b.tsAnyKeyword() // Should not happen for valid CDDL?
            } else if (intersections.length === 1) {
                value = intersections[0]
            } else {
                value = b.tsIntersectionType(intersections)
            }

            const expr = b.tsTypeAliasDeclaration(id, value)
            expr.typeParameters = createTypeParameterDeclaration(assignment.GenericParameters)
            expr.comments = getAssignmentComments(assignment)
            return exportWithComments(expr)
        }

        const props = properties as Property[]

        /**
         * transform CDDL groups like `Extensible = (*text => any)` or `Ports = { * 3..255 => int }`
         */
        if (props.length === 1) {
            const prop = props[0]
            const propType = Array.isArray(prop.Type) ? prop.Type : [prop.Type]
            const isExplicitTypedMapKey =
                isRangeKeyProperty(prop) ||
                (typeof prop.KeyType === 'string' && RECORD_KEY_TYPES.has(prop.KeyType))
            if (isExplicitTypedMapKey || (propType.length === 1 && isRecordKeyProperty(prop))) {
                const value = parseUnionType(assignment, options)
                const expr = b.tsTypeAliasDeclaration(id, value)
                expr.typeParameters = createTypeParameterDeclaration(assignment.GenericParameters)
                expr.comments = getAssignmentComments(assignment)
                return exportWithComments(expr)
            }
        }

        // Check if extended interfaces are likely unions or conflicting types
        // In CDDL, including a group (Name '') that is defined elsewhere as a choice (union)
        // is valid, but TypeScript interfaces cannot extend unions.
        // We can't easily know if the referenced group is a union without a symbol table or 2-pass.
        // However, if we simply use type intersection for ALL group inclusions, it is always safe.
        // (Interface extending Interface is same as Type = Interface & Interface)
        // Let's refactor to use Type Alias with Intersection if there are any mixins.

        const mixins = props.filter(isUnNamedProperty)

        if (mixins.length > 0) {
            // It has mixins (extensions). Use type alias with intersection to be safe against unions.
            // Type = (Mixin1 & Mixin2 & { OwnProps })

            const intersections: any[] = []

            for (const mixin of mixins) {
                // If mixin is a group choice (e.g. `(A // B)`), the parser returns a Group object
                // with Properties containing the choices. We need to extract them.
                if (Array.isArray(mixin.Type) && mixin.Type.length > 1) {
                     // Check if it's a choice of types
                     const unionOptions: any[] = []
                     for (const t of mixin.Type) {
                         const ref = extractRefTarget(t)
                         if (ref) unionOptions.push(createTypeReference(ref.name, ref.genericArgs, options))
                     }
                     if (unionOptions.length > 0) {
                        intersections.push(b.tsParenthesizedType(b.tsUnionType(unionOptions)))
                        continue
                     }
                }

                if (isGroup(mixin.Type) && Array.isArray(mixin.Type.Properties)) {
                    const group = mixin.Type
                    const choices: any[] = []

                    for (const prop of group.Properties) {
                        // Choices are wrapped in arrays in the properties
                        const choiceProps = Array.isArray(prop) ? prop : [prop]
                        if (choiceProps.length > 1) { // It's a choice within the mixin group
                            const unionOptions: any[] = []
                            for (const option of choiceProps) {
                                const ref = extractRefTarget(option.Type)
                                if (ref) unionOptions.push(createTypeReference(ref.name, ref.genericArgs, options))
                            }
                            if (unionOptions.length > 0) {
                                choices.push(b.tsParenthesizedType(b.tsUnionType(unionOptions)))
                                continue
                            }
                        }

                        for (const option of choiceProps) {
                            let refTarget: { name: string, genericArgs?: (PropertyType | PropertyType[])[] } | undefined
                            const type = option.Type

                            if (typeof type === 'string') {
                                refTarget = { name: type }
                            } else if (Array.isArray(type)) {
                                if (type.length > 1) {
                                    const unionChoices: any[] = []
                                    for (const t of type) {
                                        const ref = extractRefTarget(t)
                                        if (ref) unionChoices.push(createTypeReference(ref.name, ref.genericArgs, options))
                                    }

                                    if (unionChoices.length > 0) {
                                        choices.push(b.tsParenthesizedType(b.tsUnionType(unionChoices)))
                                        continue
                                    }
                                } else if (type.length === 1 && Array.isArray(type[0])) {
                                  // Handle nested union e.g. [ [ A, B ] ] which seems common in some parsers for choices
                                  const nested = type[0]
                                  if (nested.length > 1) {
                                       const unionChoices: any[] = []
                                       for (const t of nested) {
                                          const ref = extractRefTarget(t)
                                          if (ref) unionChoices.push(createTypeReference(ref.name, ref.genericArgs, options))
                                      }
                                      if (unionChoices.length > 0) {
                                          choices.push(b.tsParenthesizedType(b.tsUnionType(unionChoices)))
                                          continue
                                      }
                                  }
                                }

                                refTarget = extractRefTarget(type)
                            } else if (type && typeof type === 'object') {
                                if (isGroup(type) && Array.isArray(type.Properties)) {
                                    choices.push(b.tsTypeLiteral(parseObjectType(type.Properties as Property[], options)))
                                    continue
                                }
                                refTarget = extractRefTarget(type)
                            }

                            // If we found a refTarget, push it. Note that if this was a choice we handled above, we skip this
                            if (refTarget) {
                                choices.push(
                                    createTypeReference(refTarget.name, refTarget.genericArgs, options)
                                )
                            }
                        }
                    }

                    if (choices.length > 0) {
                        // Unions inside intersections must be parenthesized to avoid ambiguity
                        // e.g. (A | B) & C vs A | (B & C)
                        const union = b.tsUnionType(choices)
                        intersections.push(b.tsParenthesizedType(union))
                        continue
                    }
                }

                const propType = mixin.Type as PropertyType[]

                if (typeof propType === 'string' && NATIVE_TYPES[propType]) {
                    intersections.push(NATIVE_TYPES[propType])
                    continue
                }

                const groupRef = propType[0] as PropertyReference

                // Handle nested inline groups if any (though usually flat here if name is empty?)
                const value = (groupRef?.Value || (groupRef as any)?.Type) as string
                if (value) {
                     intersections.push(
                         createTypeReference(value, groupRef?.GenericArguments, options)
                     )
                }
            }

            const ownProps = props.filter(p => !isUnNamedProperty(p))
            if (ownProps.length > 0) {
                 intersections.push(b.tsTypeLiteral(parseObjectType(ownProps, options)))
            }

            let value: any
            if (intersections.length === 1) {
                value = intersections[0]
            } else {
                value = b.tsIntersectionType(intersections)
            }

            const expr = b.tsTypeAliasDeclaration(id, value)
            expr.typeParameters = createTypeParameterDeclaration(assignment.GenericParameters)
            expr.comments = getAssignmentComments(assignment)
            return exportWithComments(expr)
        }

        // Fallback to interface if no mixins (pure object)
        const objectType = parseObjectType(props, options)

        const expr = b.tsInterfaceDeclaration(id, b.tsInterfaceBody(objectType))
        expr.typeParameters = createTypeParameterDeclaration(assignment.GenericParameters)
        expr.comments = getAssignmentComments(assignment)
        return exportWithComments(expr)
    }

    if (isCDDLArray(assignment)) {
        const id = b.identifier(pascalCase(assignment.Name))

        const assignmentValues = assignment.Values[0]

        if (Array.isArray(assignmentValues)) {
            // It's a choice/union in the array definition
            // e.g. Foo = [ (A | B) ]
            // assignment.Values[0] is Property[] (the choices)
            // We need to parse each choice.
            const obj = assignmentValues.map((prop) => {
                 const t = Array.isArray(prop.Type) ? prop.Type[0] : prop.Type
                 return parseUnionType(t, options)
            })
            const value = b.tsArrayType(b.tsParenthesizedType(b.tsUnionType(obj)))
            const expr = b.tsTypeAliasDeclaration(id, value)
            expr.typeParameters = createTypeParameterDeclaration(assignment.GenericParameters)
            expr.comments = getAssignmentComments(assignment)
            return exportWithComments(expr)
        }

        if (
            assignment.GenericParameters &&
            assignment.GenericParameters.length > 0 &&
            assignment.Values.every((v) => !Array.isArray(v))
        ) {
            const values = assignment.Values as Property[]
            const isSingleUnbounded =
                values.length === 1 &&
                (values[0].Occurrence?.n ?? 1) === 0 &&
                (values[0].Occurrence?.m ?? 1) === Infinity

            const value = isSingleUnbounded
                ? (() => {
                    const elemType = buildPropertyUnionTSType(values[0], options)
                    return b.tsArrayType(wrapArrayElementType(elemType))
                })()
                : buildGenericArrayTSType(values, assignment.Name, options)

            const expr = b.tsTypeAliasDeclaration(id, value)
            expr.typeParameters = createTypeParameterDeclaration(assignment.GenericParameters)
            expr.comments = getAssignmentComments(assignment)
            return exportWithComments(expr)
        }

        // Standard array
        const firstType = assignmentValues.Type
        const obj = flattenUnionMembers(
            Array.isArray(firstType)
                ? firstType.map((type) => parseUnionType(type, options))
                : isCDDLArray(firstType)
                    ? firstType.Values.map((val: any) => parseUnionType(Array.isArray(val.Type) ? val.Type[0] : val.Type, options))
                    : [parseUnionType(firstType, options)]
        )

        const value = b.tsArrayType(
            obj.length === 1
                ? obj[0]
                : b.tsParenthesizedType(b.tsUnionType(obj))
        )
        const expr = b.tsTypeAliasDeclaration(id, value)
        expr.typeParameters = createTypeParameterDeclaration(assignment.GenericParameters)
        expr.comments = getAssignmentComments(assignment)
        return exportWithComments(expr)
    }

    throw new Error(`Unknown assignment type "${(assignment as any).Type}"`)
}

function buildPropertyUnionTSType (val: Property, options: TransformSettings): any {
    const rawTypes = Array.isArray(val.Type) ? val.Type : [val.Type]
    const members = flattenUnionMembers(rawTypes.map((type) => parseUnionType(type, options)))
    return members.length === 1 ? members[0] : b.tsUnionType(members)
}

function wrapArrayElementType (elemType: any): any {
    return elemType && elemType.type === 'TSUnionType'
        ? b.tsParenthesizedType(elemType)
        : elemType
}

const MAX_TUPLE_OCCURRENCE = 32

function buildGenericArrayTSType (
    values: Property[],
    assignmentName: string,
    options: TransformSettings
): any {
    const tupleItems: any[] = []
    let hasRest = false
    let hasOptional = false

    for (const val of values) {
        const elemType = buildPropertyUnionTSType(val, options)
        const n = val.Occurrence?.n ?? 1
        const m = val.Occurrence?.m ?? 1

        if (n < 0 || m < n) {
            throw new Error(
                `Unsupported occurrence range ${n}..${m} in generic array "${assignmentName}"`
            )
        }

        if (m === Infinity) {
            if (hasRest || hasOptional) {
                throw new Error(
                    `Unsupported generic array "${assignmentName}": TypeScript tuples cannot express multiple unbounded repetitions or an unbounded repetition after an optional element`
                )
            }
            if (n > MAX_TUPLE_OCCURRENCE) {
                throw new Error(
                    `Unsupported occurrence count ${n} in generic array "${assignmentName}"`
                )
            }
            for (let i = 0; i < n; i++) {
                tupleItems.push(elemType)
            }
            tupleItems.push(b.tsRestType(b.tsArrayType(wrapArrayElementType(elemType))))
            hasRest = true
            continue
        }

        if (!Number.isFinite(m) || m > MAX_TUPLE_OCCURRENCE) {
            throw new Error(
                `Unsupported occurrence upper bound ${m} in generic array "${assignmentName}"`
            )
        }

        if (n > 0 && hasOptional) {
            throw new Error(
                `Unsupported generic array "${assignmentName}": TypeScript tuples cannot place a required element after an optional element`
            )
        }

        for (let i = 0; i < n; i++) {
            tupleItems.push(elemType)
        }

        if (m > n) {
            if (hasRest) {
                throw new Error(
                    `Unsupported generic array "${assignmentName}": TypeScript tuples cannot place an optional element after an unbounded repetition`
                )
            }
            for (let i = n; i < m; i++) {
                tupleItems.push(b.tsOptionalType(wrapArrayElementType(elemType)))
            }
            hasOptional = true
        }
    }

    return b.tsTupleType(tupleItems)
}

function isNumericPropertyName (name: string): boolean {
    if (name.length === 0) {
        return false
    }
    const num = Number(name)
    return Number.isFinite(num) && String(num) === name
}

function dedupeTSTypes (types: TSTypeKind[]): TSTypeKind[] {
    const seen = new Set<string>()
    const unique: TSTypeKind[] = []
    for (const typeNode of types) {
        const key = print(typeNode).code
        if (seen.has(key)) {
            continue
        }
        seen.add(key)
        unique.push(typeNode)
    }
    return unique
}

function parseObjectType (props: Property[], options: TransformSettings): ObjectBody {
    const namedPropInfo: { isNumeric: boolean, types: TSTypeKind[] }[] = []
    const pendingIndexes: {
        slotIndex: number
        prop: Property
        keyIdentifier: types.namedTypes.Identifier
        isNumericIndex: boolean
        baseMembers: TSTypeKind[]
        comments: string[]
    }[] = []

    const propItems: ObjectBody = []
    for (const prop of props) {
        /**
         * Empty groups like
         * {
         *   HasCut: false,
         *   Occurrence: { n: 1, m: 1 },
         *   Name: '',
         *   Type: [ { Type: 'group', Value: 'Extensible', Unwrapped: false } ],
         *   Comment: ''
         * }
         * are ignored and later added as interface extensions
         */
        if (isUnNamedProperty(prop)) {
            continue
        }

        const cddlType: PropertyType[] = Array.isArray(prop.Type) ? prop.Type : [prop.Type]
        const comments: string[] = prop.Comments.map((c) => ` ${c.Content}`)

        if (isExtensibleRecordProperty(prop)) {
            const keyIdentifier = b.identifier('key')
            const keyTSType = getRecordKeyTSType(prop)
            const isNumericIndex = keyTSType.type === 'TSNumberKeyword'
            keyIdentifier.typeAnnotation = b.tsTypeAnnotation(keyTSType)

            const baseMembers = flattenUnionMembers(cddlType.map((t) => parseUnionType(t, options)))
            const slotIndex = propItems.length
            propItems.push(null as unknown as ObjectBody[number])
            pendingIndexes.push({
                slotIndex,
                prop,
                keyIdentifier,
                isNumericIndex,
                baseMembers,
                comments
            })
            continue
        }

        const id = createPropertyKey(prop.Name, options)

        if (prop.Operator && prop.Operator.Type === 'default') {
            const defaultValue = parseDefaultValue(prop.Operator)
            defaultValue && comments.length && comments.push('') // add empty line if we have previous comments
            defaultValue && comments.push(` @default ${defaultValue}`)
        }

        const type = cddlType.map((t) => {
            const unionType = parseUnionType(t, options)
            if (unionType) {
                const defaultValue = parseDefaultValue((t as PropertyReference).Operator)
                defaultValue && comments.length && comments.push('') // add empty line if we have previous comments
                defaultValue && comments.push(` @default ${defaultValue}`)
                return unionType
            }


            throw new Error(`Couldn't parse property ${JSON.stringify(t)}`)
        })

        const flattenedTypes = flattenUnionMembers(type)
        namedPropInfo.push({
            isNumeric: isNumericPropertyName(prop.Name),
            types: flattenedTypes
        })

        const typeAnnotation = b.tsTypeAnnotation(b.tsUnionType(flattenedTypes))
        const isOptional = prop.Occurrence.n === 0
        const propSignature = b.tsPropertySignature(id, typeAnnotation, isOptional)
        propSignature.comments = comments.length ? [b.commentBlock(`*\n *${comments.join('\n *')}\n `)] : []
        propItems.push(propSignature)
    }

    for (const pending of pendingIndexes) {
        const { slotIndex, prop, keyIdentifier, isNumericIndex, baseMembers, comments } = pending
        const hasTopType = baseMembers.some(
            (member) => member.type === 'TSAnyKeyword' || member.type === 'TSUnknownKeyword'
        )
        const hasTypeRef = baseMembers.some((member) => member.type === 'TSTypeReference')
        const shouldWidenForNamedProps =
            !hasTopType &&
            (typeof prop.KeyType === 'string' || isNumericIndex || !hasTypeRef)

        const compatibleNamedTypes = shouldWidenForNamedProps
            ? namedPropInfo
                .filter((info) => (!isNumericIndex || info.isNumeric))
                .flatMap((info) => info.types)
            : []

        const indexValueMembers = dedupeTSTypes([
            ...baseMembers,
            ...compatibleNamedTypes,
            b.tsUndefinedKeyword()
        ])

        const indexSignature = b.tsIndexSignature(
            [keyIdentifier],
            b.tsTypeAnnotation(
                indexValueMembers.length === 1
                    ? indexValueMembers[0]
                    : b.tsUnionType(indexValueMembers)
            )
        )
        indexSignature.comments = comments.length
            ? [b.commentBlock(`*\n *${comments.join('\n *')}\n `)]
            : []
        propItems[slotIndex] = indexSignature
    }

    return propItems
}

function parseTemplateLiteralType (template: string): TSTypeKind {
    const ast = parse(`type __CDDLTemplate = ${template};`, {
        parser: typescriptParser,
        sourceFileName: 'cddl2Ts.ts',
        sourceRoot: process.cwd()
    }) satisfies types.namedTypes.File
    return (ast.program.body[0] as types.namedTypes.TSTypeAliasDeclaration).typeAnnotation
}

function escapeTemplateLiteralSegment (segment: string): string {
    return segment
        .replace(/\\/g, '\\\\')
        .replace(/`/g, '\\`')
        .replace(/\$\{/g, '\\${')
}

function regexpPatternToTemplateLiteral (pattern: string): string | undefined {
    const normalized = pattern.startsWith('^') && pattern.endsWith('$')
        ? pattern.slice(1, -1)
        : pattern

    if (!normalized.includes('.+')) {
        return
    }

    const wildcardOnlyPattern = normalized.replace(/(\.\+)+/g, '')
    if (wildcardOnlyPattern.includes('(') || wildcardOnlyPattern.includes('[') || wildcardOnlyPattern.includes('\\')) {
        return
    }

    const segments = normalized.split(/(?:\.\+)+/g)
    if (segments.length <= 1) {
        return
    }

    return `\`${segments.map(escapeTemplateLiteralSegment).join('${string}')}\``
}

function parseNativeTypeWithOperator (t: NativeTypeWithOperator): TSTypeKind | undefined {
    if (typeof t.Type !== 'string') {
        return
    }

    const regexpPattern = getRegexpPattern(t)
    const templateLiteral = regexpPattern && regexpPatternToTemplateLiteral(regexpPattern)
    if (templateLiteral) {
        return parseTemplateLiteralType(templateLiteral)
    }

    return NATIVE_TYPES[t.Type]
}

function flattenUnionMembers (members: TSTypeKind[]): TSTypeKind[] {
    return members.flatMap((member) => member.type === 'TSUnionType' ? member.types : [member])
}

function parseUnionType (t: PropertyType | Assignment, options: TransformSettings): TSTypeKind {
    if (typeof t === 'string') {
        if (!NATIVE_TYPES[t]) {
            throw new Error(`Unknown native type: "${t}`)
        }
        return NATIVE_TYPES[t]
    } else if (isNativeTypeWithOperator(t) && typeof t.Type === 'string') {
        const nativeType = parseNativeTypeWithOperator(t)
        if (!nativeType) {
            throw new Error(`Unknown native type with operator: ${JSON.stringify(t)}`)
        }
        return nativeType
    } else if ((t as any).Type && typeof (t as any).Type === 'string' && NATIVE_TYPES[(t as any).Type]) {
        return NATIVE_TYPES[(t as any).Type]
    } else if (isPropertyReference(t) && t.Value === 'null' && !isLiteralWithValue(t)) {
        // a bare `null` reference is the null type; a quoted "null" is a string literal
        return b.tsNullKeyword()
    } else if (isGroup(t)) {
        /**
         * check if we have special groups
         */
        if (isGroup(t) && !isNamedGroupReference(t) && t.Properties) {
            const prop = t.Properties

            /**
             * Check if we have choices in the group (arrays of Properties)
             */
            if (prop.some(p => Array.isArray(p))) {
                const choices: TSTypeKind[] = []
                for (const choice of prop) {
                    const subProps = Array.isArray(choice) ? choice : [choice]

                    if (subProps.length === 1 && isUnNamedProperty(subProps[0])) {
                        const first = subProps[0]
                        const subType = Array.isArray(first.Type) ? first.Type[0] : first.Type
                        choices.push(parseUnionType(subType as PropertyType, options))
                        continue
                    }

                    if (subProps.every(isUnNamedProperty)) {
                        const tupleItems = subProps.map((p) => {
                            const subType = Array.isArray(p.Type) ? p.Type[0] : p.Type
                            return parseUnionType(subType as PropertyType, options)
                        })
                        choices.push(b.tsTupleType(tupleItems))
                        continue
                    }

                    choices.push(b.tsTypeLiteral(parseObjectType(subProps, options)))
                }
                return b.tsUnionType(choices)
            }

            if ((prop as Property[]).every(isUnNamedProperty)) {
                 const items = (prop as Property[]).map(p => {
                       const t = Array.isArray(p.Type) ? p.Type[0] : p.Type
                       return parseUnionType(t as PropertyType, options)
                 })

                 if (items.length === 1) return items[0];
                 return b.tsTupleType(items);
            }

            /**
             * {*text => text} or {* 3..255 => int} which will be transformed to `Record<string, string>` / `Record<number, number>`
             */
            if (prop.length === 1 && isRecordKeyProperty(prop[0] as Property)) {
                const recordProp = prop[0] as Property
                const valTypes = Array.isArray(recordProp.Type) ? recordProp.Type : [recordProp.Type]
                const parsedVals = flattenUnionMembers(valTypes.map((vt) => parseUnionType(vt, options)))
                return b.tsTypeReference(
                    b.identifier('Record'),
                    b.tsTypeParameterInstantiation([
                        getRecordKeyTSType(recordProp),
                        parsedVals.length === 1 ? parsedVals[0] : b.tsUnionType(parsedVals)
                    ])
                )
            }

            /**
             * e.g. ?attributes: {*foo => text},
             */
            return b.tsTypeLiteral(parseObjectType(t.Properties as Property[], options))
        } else if (isNamedGroupReference(t)) {
            return createTypeReference(
                t.Value,
                (t as PropertyReference).GenericArguments,
                options
            )
        }
    throw new Error(`Unknown group type: ${JSON.stringify(t)}`)
    } else if (isLiteralWithValue(t)) {
        if (t.IsBytes) return NATIVE_TYPES.bstr
        if (typeof t.Value === 'string') return b.tsLiteralType(b.stringLiteral(t.Value))
        if (typeof t.Value === 'number') return b.tsLiteralType(b.numericLiteral(t.Value))
        if (typeof t.Value === 'boolean') return b.tsLiteralType(b.booleanLiteral(t.Value))
        if (typeof t.Value === 'bigint') return b.tsLiteralType(b.bigIntLiteral(t.Value.toString()))
        if (t.Value === null) return b.tsNullKeyword()
        throw new Error(`Unsupported literal type: ${JSON.stringify(t)}`)
    } else if (isCDDLArray(t)) {
        const firstVal = (t as Array).Values[0] as Property | undefined
        if (!firstVal) {
            return b.tsArrayType(NATIVE_TYPES.any)
        }
        const types = firstVal.Type as PropertyType | PropertyType[]
        const typedTypes = flattenUnionMembers(
            (Array.isArray(types) ? types : [types]).map((val) => parseUnionType(val, options))
        )

        if (typedTypes.length > 1) {
            return b.tsArrayType(b.tsParenthesizedType(b.tsUnionType(typedTypes)))
        }

        if (!typedTypes[0]) {
             console.log('typedTypes[0] is missing!', types, typedTypes);
        }
        return b.tsArrayType(typedTypes[0])
    } else if (isRange(t)) {
        return b.tsNumberKeyword()
    } else if (isNativeTypeWithOperator(t)) {
        if (Array.isArray(t.Type) && t.Type.length > 0) {
            const members = flattenUnionMembers(t.Type.map((item) => parseUnionType(item, options)))
            return members.length === 1 ? members[0] : b.tsUnionType(members)
        }
        if (!Array.isArray(t.Type)) {
            return parseUnionType(t.Type as PropertyType, options)
        }
    }

    throw new Error(`Unknown union type: ${JSON.stringify(t)}`)
}

function parseDefaultValue (operator?: Operator) {
    if (!operator || operator.Type !== 'default') {
        return
    }

    const operatorValue = operator.Value as PropertyReference
    if (operator.Value === 'null') {
        return operator.Value
    }

    if (operatorValue.Type !== 'literal') {
        throw new Error(`Can't parse operator default value of ${JSON.stringify(operator)}`)
    }
    return typeof operatorValue.Value === 'string'
        ? `'${operatorValue.Value}'`
        : operatorValue.Value as unknown as string
}
